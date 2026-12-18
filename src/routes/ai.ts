import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { AppError, fail, ok, validateJson } from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import { enforceDailyAiLimit, generate, generateStream } from '../services/ai/index.js';
import type { AppEnv } from '../types/hono.js';

const partSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string().min(1).max(20000),
  }),
  z.object({
    type: z.literal('image'),
    mimeType: z.string().trim().min(1).max(100),
    data: z.string().optional(),
    url: z.string().url().optional(),
  }),
  z.object({
    type: z.literal('file'),
    mimeType: z.string().trim().min(1).max(100),
    name: z.string().trim().max(255).optional(),
    data: z.string().min(1),
  }),
]);

const aiMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.union([z.string().min(1).max(20000), z.array(partSchema).min(1).max(10)]),
});

const aiGenerateSchema = z.object({
  system: z.string().max(10000).optional(),
  messages: z.array(aiMessageSchema).min(1, 'Minimal 1 pesan harus dikirim.').max(50),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(32768).optional(),
  responseFormat: z.enum(['text', 'json']).optional().default('text'),
  stream: z.boolean().optional().default(false),
});

const ai = new Hono<AppEnv>();

ai.use('*', requireAuth);

// POST /api/v1/ai/generate (tanpa menyimpan ke database, mendukung teks, gambar base64, file, & stream)
ai.post('/generate', validateJson(aiGenerateSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');

  try {
    await enforceDailyAiLimit(userId);

    const input = {
      system: body.system,
      messages: body.messages,
      temperature: body.temperature,
      maxOutputTokens: body.maxOutputTokens,
      responseFormat: body.responseFormat,
    };

    if (!body.stream) {
      const output = await generate(input);
      return ok(c, output);
    }

    return streamSSE(c, async (sse) => {
      const abortController = new AbortController();
      const rawSignal = c.req.raw.signal;
      const onRawAbort = () => abortController.abort();

      if (rawSignal.aborted) {
        abortController.abort();
      } else {
        rawSignal.addEventListener('abort', onRawAbort, { once: true });
      }
      sse.onAbort(() => abortController.abort());

      try {
        for await (const event of generateStream(input, {
          signal: abortController.signal,
        })) {
          if (abortController.signal.aborted) break;

          if (event.type === 'delta') {
            await sse.writeSSE({
              event: 'delta',
              data: JSON.stringify({ text: event.text }),
            });
          } else if (event.type === 'done') {
            await sse.writeSSE({
              event: 'done',
              data: JSON.stringify({
                usage: event.usage,
                finishReason: event.finishReason,
                model: event.model,
                provider: event.provider,
              }),
            });
          }
        }
      } catch (err) {
        const code = err instanceof AppError ? err.code : 'AI_STREAM_ERROR';
        const message =
          err instanceof AppError
            ? err.message
            : 'Terjadi gangguan saat streaming respons AI.';
        if (!abortController.signal.aborted) {
          await sse.writeSSE({
            event: 'error',
            data: JSON.stringify({ code, message }),
          });
        }
      } finally {
        rawSignal.removeEventListener('abort', onRawAbort);
      }
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AiGenerateError]', err);
    return fail(c, 500, 'AI_GENERATE_FAILED', 'Gagal memproses permintaan AI.');
  }
});

export default ai;
