import { normalizeMessagesAttachments, stripThinkBlocks } from '../utils.js';
import type {
  AiAdapter,
  AiBuiltRequest,
  AiGenerateInput,
  AiGenerateOutput,
  AiPart,
  AiProviderConfig,
  AiStreamChunkResult,
} from '../types.js';

function toGeminiParts(content: string | AiPart[]): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return [{ text: content }];
  }

  return content.map((part) => {
    if (part.type === 'text') {
      return { text: part.text };
    }
    if (part.type === 'image') {
      return {
        inlineData: {
          mimeType: part.mimeType,
          data: part.data ?? '',
        },
      };
    }
    return {
      inlineData: {
        mimeType: part.mimeType,
        data: part.data,
      },
    };
  });
}

function resolveGeminiUrl(endpoint: string, model: string, stream: boolean): string {
  const cleaned = endpoint.replace(/\/+$/, '');
  if (
    cleaned.includes(':generateContent') ||
    cleaned.includes(':streamGenerateContent')
  ) {
    if (stream && !cleaned.includes('alt=sse')) {
      return cleaned.includes('?') ? `${cleaned}&alt=sse` : `${cleaned}?alt=sse`;
    }
    return cleaned;
  }

  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  return `${cleaned}/models/${encodeURIComponent(model)}:${action}`;
}

export const geminiAdapter: AiAdapter = {
  format: 'gemini',

  buildRequest(input: AiGenerateInput, cfg: AiProviderConfig, stream: boolean): AiBuiltRequest {
    const safeMessages = normalizeMessagesAttachments(input.messages, {
      supportsImageUrl: false,
      supportsPdf: true,
    });

    const contents = safeMessages.map((msg) => ({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: toGeminiParts(msg.content),
    }));

    const generationConfig: Record<string, unknown> = {
      temperature: input.temperature ?? cfg.defaultTemperature,
      maxOutputTokens: input.maxOutputTokens ?? cfg.defaultMaxTokens,
    };

    if (input.responseFormat === 'json') {
      generationConfig.responseMimeType = 'application/json';
    }

    if (input.fastMode && /2\.5|3\.|thinking/i.test(cfg.model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const body: Record<string, unknown> = {
      contents,
      generationConfig,
    };

    if (input.system) {
      body.systemInstruction = {
        parts: [{ text: input.system }],
      };
    }

    return {
      url: resolveGeminiUrl(cfg.endpoint, cfg.model, stream),
      headers: {
        'x-goog-api-key': cfg.apiKey,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders,
      },
      body,
    };
  },

  parseResponse(json: unknown, cfg: AiProviderConfig): AiGenerateOutput {
    const data = json as {
      modelVersion?: string;
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        finishReason?: string;
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const rawText = parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text ?? '')
      .join('');

    const inputTokens = Number(data.usageMetadata?.promptTokenCount ?? 0);
    const outputTokens = Number(data.usageMetadata?.candidatesTokenCount ?? 0);
    const totalTokens = Number(
      data.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens,
    );

    return {
      text: stripThinkBlocks(rawText),
      model: data.modelVersion ?? cfg.model,
      provider: 'gemini',
      finishReason: data.candidates?.[0]?.finishReason ?? 'STOP',
      usage: { inputTokens, outputTokens, totalTokens },
    };
  },

  parseStreamChunk(dataLine: string): AiStreamChunkResult | null {
    let parsed: {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        finishReason?: string;
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    };

    try {
      parsed = JSON.parse(dataLine) as typeof parsed;
    } catch {
      return null;
    }

    const parts = parsed.candidates?.[0]?.content?.parts ?? [];
    const deltaText = parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text ?? '')
      .join('');

    const finishReason = parsed.candidates?.[0]?.finishReason;
    const usage = parsed.usageMetadata
      ? {
          inputTokens: Number(parsed.usageMetadata.promptTokenCount ?? 0),
          outputTokens: Number(parsed.usageMetadata.candidatesTokenCount ?? 0),
          totalTokens: Number(parsed.usageMetadata.totalTokenCount ?? 0),
        }
      : undefined;

    return {
      deltaText: deltaText || undefined,
      finishReason,
      usage,
      done: Boolean(finishReason),
    };
  },
};
