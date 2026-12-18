import { getEnv, type AiApiFormat } from '../../config/env.js';
import { sql } from '../../db.js';
import { AppError } from '../../lib/response.js';
import { buildMockResponse } from './adapters/mock.js';
import { getAiAdapter } from './adapters/registry.js';
import type {
  AiGenerateInput,
  AiGenerateOutput,
  AiProviderConfig,
  AiStreamEvent,
} from './types.js';
import { normalizeMessagesAttachments, ThinkStreamFilter } from './utils.js';

function parseExtraHeaders(raw: string): Record<string, string> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') {
        headers[k] = v;
      }
    }
    return headers;
  } catch {
    return {};
  }
}

function getPrimaryConfig(): AiProviderConfig {
  const env = getEnv();
  const format = env.AI_API;
  if (!format) {
    throw new AppError(
      503,
      'AI_NOT_CONFIGURED',
      'Layanan AI belum dikonfigurasi (AI_API kosong).',
    );
  }

  if (format !== 'mock' && (!env.AI_ENDPOINT || !env.AI_MODEL || !env.AI_API_KEY)) {
    throw new AppError(
      503,
      'AI_NOT_CONFIGURED',
      'Konfigurasi AI belum lengkap (AI_ENDPOINT, AI_MODEL, atau AI_API_KEY belum diisi).',
    );
  }

  return {
    format,
    endpoint: env.AI_ENDPOINT,
    model: env.AI_MODEL || 'mock-taskmate-v1',
    apiKey: env.AI_API_KEY,
    apiVersion: env.AI_API_VERSION,
    extraHeaders: parseExtraHeaders(env.AI_EXTRA_HEADERS),
    timeoutMs: env.AI_TIMEOUT_MS,
    defaultTemperature: env.AI_TEMPERATURE,
    defaultMaxTokens: env.AI_MAX_OUTPUT_TOKENS,
  };
}

function getFallbackConfig(): AiProviderConfig | null {
  const env = getEnv();
  const format: AiApiFormat | '' = env.AI_FALLBACK_API;
  if (!format) return null;

  if (
    format !== 'mock' &&
    (!env.AI_FALLBACK_ENDPOINT || !env.AI_FALLBACK_MODEL || !env.AI_FALLBACK_API_KEY)
  ) {
    return null;
  }

  return {
    format,
    endpoint: env.AI_FALLBACK_ENDPOINT,
    model: env.AI_FALLBACK_MODEL || 'mock-taskmate-fallback',
    apiKey: env.AI_FALLBACK_API_KEY,
    apiVersion: env.AI_API_VERSION,
    extraHeaders: parseExtraHeaders(env.AI_EXTRA_HEADERS),
    timeoutMs: env.AI_TIMEOUT_MS,
    defaultTemperature: env.AI_TEMPERATURE,
    defaultMaxTokens: env.AI_MAX_OUTPUT_TOKENS,
  };
}

function mapProviderHttpError(status: number, retryAfterHeader: string | null): AppError {
  if (status === 401 || status === 403) {
    return new AppError(
      502,
      'AI_AUTH_ERROR',
      'Autentikasi ke layanan AI gagal. Hubungi administrator.',
    );
  }
  if (status === 429) {
    return new AppError(
      429,
      'AI_RATE_LIMITED',
      'Layanan AI sedang sibuk. Silakan coba lagi sebentar.',
      retryAfterHeader ? { headers: { 'Retry-After': retryAfterHeader } } : undefined,
    );
  }
  return new AppError(
    502,
    'AI_UPSTREAM_ERROR',
    'Layanan AI gagal memproses permintaan saat ini.',
  );
}

async function readSafeProviderErrorDetail(response: Response): Promise<string> {
  try {
    const raw = await response.text();
    if (!raw) return '';
    const parsed = JSON.parse(raw) as {
      error?: { message?: unknown; type?: unknown; code?: unknown };
      message?: unknown;
    };
    const msg =
      typeof parsed.error?.message === 'string'
        ? parsed.error.message
        : typeof parsed.message === 'string'
          ? parsed.message
          : '';
    const code =
      typeof parsed.error?.code === 'string'
        ? parsed.error.code
        : typeof parsed.error?.type === 'string'
          ? parsed.error.type
          : '';
    const combined = [code, msg].filter(Boolean).join(': ');
    return combined.slice(0, 300);
  } catch {
    return '';
  }
}

function shouldFallback(err: unknown): boolean {
  if (err instanceof AppError) {
    return (
      err.code === 'AI_RATE_LIMITED' ||
      err.code === 'AI_TIMEOUT' ||
      err.code === 'AI_UPSTREAM_ERROR'
    );
  }
  return true;
}

function createTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal) {
  const controller = new AbortController();
  let timedOut = false;

  let timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    touch: () => {
      if (timedOut || controller.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    },
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

async function callSingleProvider(
  input: AiGenerateInput,
  cfg: AiProviderConfig,
  externalSignal?: AbortSignal,
): Promise<AiGenerateOutput> {
  if (cfg.format === 'mock') {
    // Validasi attachment sederhana untuk konsistensi
    normalizeMessagesAttachments(input.messages, {
      supportsImageUrl: true,
      supportsPdf: true,
    });
    return buildMockResponse(input, cfg);
  }

  const adapter = getAiAdapter(cfg.format);
  const built = adapter.buildRequest(input, cfg, false);
  const timeoutCtrl = createTimeoutSignal(cfg.timeoutMs, externalSignal);

  try {
    const response = await fetch(built.url, {
      method: 'POST',
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: timeoutCtrl.signal,
    });

    if (!response.ok) {
      const detail = await readSafeProviderErrorDetail(response);
      console.error(
        `[AI:${cfg.format}] HTTP ${response.status}${detail ? ` - ${detail}` : ''}`,
      );
      throw mapProviderHttpError(
        response.status,
        response.headers.get('retry-after'),
      );
    }

    const json = (await response.json()) as unknown;
    return adapter.parseResponse(json, cfg);
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (timeoutCtrl.didTimeout()) {
      console.error(`[AI:${cfg.format}] Request timeout after ${cfg.timeoutMs}ms`);
      throw new AppError(
        504,
        'AI_TIMEOUT',
        'Layanan AI terlalu lama merespons. Silakan coba lagi.',
      );
    }
    if (externalSignal?.aborted) {
      throw new AppError(499 as never, 'CLIENT_ABORTED', 'Permintaan dibatalkan.');
    }
    console.error(`[AI:${cfg.format}] Upstream failure`);
    throw new AppError(
      502,
      'AI_UPSTREAM_ERROR',
      'Gagal menghubungi layanan AI.',
    );
  } finally {
    timeoutCtrl.cleanup();
  }
}

async function* streamSingleProvider(
  input: AiGenerateInput,
  cfg: AiProviderConfig,
  externalSignal?: AbortSignal,
): AsyncGenerator<AiStreamEvent> {
  if (cfg.format === 'mock') {
    normalizeMessagesAttachments(input.messages, {
      supportsImageUrl: true,
      supportsPdf: true,
    });
    const mockRes = buildMockResponse(input, cfg);
    const words = mockRes.text.split(/(\s+)/);
    for (const piece of words) {
      if (externalSignal?.aborted) return;
      if (piece.length > 0) {
        yield { type: 'delta', text: piece };
      }
      await new Promise((resolve) => setTimeout(resolve, 18));
    }
    yield {
      type: 'done',
      usage: mockRes.usage,
      finishReason: mockRes.finishReason,
      model: mockRes.model,
      provider: mockRes.provider,
    };
    return;
  }

  const adapter = getAiAdapter(cfg.format);
  const built = adapter.buildRequest(input, cfg, true);
  const timeoutCtrl = createTimeoutSignal(cfg.timeoutMs, externalSignal);

  let response: Response;
  try {
    response = await fetch(built.url, {
      method: 'POST',
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: timeoutCtrl.signal,
    });

    if (!response.ok || !response.body) {
      const detail = await readSafeProviderErrorDetail(response);
      console.error(
        `[AIStream:${cfg.format}] HTTP ${response.status}${detail ? ` - ${detail}` : ''}`,
      );
      throw mapProviderHttpError(
        response.status,
        response.headers.get('retry-after'),
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const thinkFilter = new ThinkStreamFilter();

    let sseBuffer = '';
    let finishReason = 'stop';
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      timeoutCtrl.touch();
      if (externalSignal?.aborted) {
        await reader.cancel();
        return;
      }

      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice('data:'.length).trim();
        if (!payload) continue;

        const chunk = adapter.parseStreamChunk(payload, cfg);
        if (!chunk) continue;

        if (chunk.usage?.inputTokens !== undefined) {
          inputTokens = chunk.usage.inputTokens;
        }
        if (chunk.usage?.outputTokens !== undefined) {
          outputTokens = chunk.usage.outputTokens;
        }
        if (chunk.usage?.totalTokens !== undefined) {
          totalTokens = chunk.usage.totalTokens;
        }
        if (chunk.finishReason) {
          finishReason = chunk.finishReason;
        }

        if (chunk.deltaText) {
          const cleanText = thinkFilter.push(chunk.deltaText);
          if (cleanText.length > 0) {
            yield { type: 'delta', text: cleanText };
          }
        }
      }
    }

    const remaining = thinkFilter.flush();
    if (remaining.length > 0) {
      yield { type: 'delta', text: remaining };
    }

    yield {
      type: 'done',
      finishReason,
      model: cfg.model,
      provider: cfg.format,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: totalTokens || inputTokens + outputTokens,
      },
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (timeoutCtrl.didTimeout()) {
      console.error(`[AIStream:${cfg.format}] Timeout after ${cfg.timeoutMs}ms`);
      throw new AppError(
        504,
        'AI_TIMEOUT',
        'Streaming AI terhenti karena batas waktu terlampaui.',
      );
    }
    if (externalSignal?.aborted) {
      return;
    }
    console.error(`[AIStream:${cfg.format}] Upstream stream failure`);
    throw new AppError(
      502,
      'AI_UPSTREAM_ERROR',
      'Koneksi streaming ke layanan AI terputus.',
    );
  } finally {
    timeoutCtrl.cleanup();
  }
}

/**
 * Fungsi utama pemanggilan AI non-streaming dengan fallback otomatis.
 */
export async function generate(
  input: AiGenerateInput,
  options?: { signal?: AbortSignal },
): Promise<AiGenerateOutput> {
  const primary = getPrimaryConfig();
  try {
    return await callSingleProvider(input, primary, options?.signal);
  } catch (err) {
    const fallback = getFallbackConfig();
    if (fallback && shouldFallback(err) && !options?.signal?.aborted) {
      console.warn(`[AI] Fallback ke provider ${fallback.format}`);
      return callSingleProvider(input, fallback, options?.signal);
    }
    throw err;
  }
}

/**
 * Fungsi utama streaming AI (SSE) dengan fallback otomatis jika belum ada token terkirim.
 */
export async function* generateStream(
  input: AiGenerateInput,
  options?: { signal?: AbortSignal },
): AsyncGenerator<AiStreamEvent> {
  const primary = getPrimaryConfig();
  let emittedDelta = false;

  try {
    for await (const ev of streamSingleProvider(input, primary, options?.signal)) {
      if (ev.type === 'delta') {
        emittedDelta = true;
      }
      yield ev;
    }
  } catch (err) {
    const fallback = getFallbackConfig();
    if (
      !emittedDelta &&
      fallback &&
      shouldFallback(err) &&
      !options?.signal?.aborted
    ) {
      console.warn(`[AIStream] Fallback ke provider ${fallback.format}`);
      yield* streamSingleProvider(input, fallback, options?.signal);
      return;
    }
    throw err;
  }
}

/**
 * Cek batas harian pesan user berdasarkan zona waktu user di tabel users dan messages.
 */
export async function enforceDailyAiLimit(userId: string): Promise<void> {
  const env = getEnv();
  const rows = await sql`
    SELECT COUNT(*)::int AS count
    FROM messages m
    INNER JOIN conversations c ON c.id = m.conversation_id
    INNER JOIN users u ON u.id = c.user_id
    WHERE c.user_id = ${userId}::uuid
      AND m.role = 'user'
      AND (m.created_at AT TIME ZONE u.timezone)::date = (NOW() AT TIME ZONE u.timezone)::date
  `;

  const todayCount = Number(rows[0]?.count ?? 0);
  if (todayCount >= env.AI_DAILY_LIMIT_PER_USER) {
    throw new AppError(
      429,
      'DAILY_LIMIT_REACHED',
      `Batas harian penggunaan AI (${env.AI_DAILY_LIMIT_PER_USER} pesan/hari) telah tercapai.`,
    );
  }
}
