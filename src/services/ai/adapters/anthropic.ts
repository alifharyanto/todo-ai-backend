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

function toAnthropicContent(
  content: string | AiPart[],
): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;

  return content.map((part) => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text };
    }
    if (part.type === 'image') {
      if (part.url && !part.data) {
        return {
          type: 'image',
          source: { type: 'url', url: part.url },
        };
      }
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: part.mimeType,
          data: part.data ?? '',
        },
      };
    }
    return {
      type: 'document',
      source: {
        type: 'base64',
        media_type: part.mimeType,
        data: part.data,
      },
    };
  });
}

function resolveAnthropicUrl(endpoint: string): string {
  const cleaned = endpoint.replace(/\/+$/, '');
  if (cleaned.endsWith('/messages')) {
    return cleaned;
  }
  if (cleaned.endsWith('/v1')) {
    return `${cleaned}/messages`;
  }
  return `${cleaned}/v1/messages`;
}

export const anthropicAdapter: AiAdapter = {
  format: 'anthropic',

  buildRequest(input: AiGenerateInput, cfg: AiProviderConfig, stream: boolean): AiBuiltRequest {
    const safeMessages = normalizeMessagesAttachments(input.messages, {
      supportsImageUrl: true,
      supportsPdf: true,
    });

    const body: Record<string, unknown> = {
      model: cfg.model,
      max_tokens: input.maxOutputTokens ?? cfg.defaultMaxTokens,
      temperature: input.temperature ?? cfg.defaultTemperature,
      stream,
      messages: safeMessages.map((msg) => ({
        role: msg.role,
        content: toAnthropicContent(msg.content),
      })),
    };

    if (input.system) {
      body.system = input.system;
    }

    return {
      url: resolveAnthropicUrl(cfg.endpoint),
      headers: {
        'x-api-key': cfg.apiKey,
        'anthropic-version': cfg.apiVersion || '2023-06-01',
        'Content-Type': 'application/json',
        ...cfg.extraHeaders,
      },
      body,
    };
  },

  parseResponse(json: unknown, cfg: AiProviderConfig): AiGenerateOutput {
    const data = json as {
      model?: string;
      content?: Array<{ type?: string; text?: string }>;
      stop_reason?: string | null;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const rawText = (data.content ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text ?? '')
      .join('');

    const inputTokens = Number(data.usage?.input_tokens ?? 0);
    const outputTokens = Number(data.usage?.output_tokens ?? 0);

    return {
      text: stripThinkBlocks(rawText),
      model: data.model ?? cfg.model,
      provider: 'anthropic',
      finishReason: data.stop_reason ?? 'end_turn',
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      },
    };
  },

  parseStreamChunk(dataLine: string): AiStreamChunkResult | null {
    let parsed: {
      type?: string;
      delta?: { type?: string; text?: string; stop_reason?: string };
      message?: { usage?: { input_tokens?: number; output_tokens?: number } };
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    try {
      parsed = JSON.parse(dataLine) as typeof parsed;
    } catch {
      return null;
    }

    if (parsed.type === 'message_start' && parsed.message?.usage) {
      return {
        usage: {
          inputTokens: Number(parsed.message.usage.input_tokens ?? 0),
        },
      };
    }

    if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') {
      return { deltaText: parsed.delta.text };
    }

    if (parsed.type === 'message_delta') {
      return {
        finishReason: parsed.delta?.stop_reason,
        usage: parsed.usage
          ? { outputTokens: Number(parsed.usage.output_tokens ?? 0) }
          : undefined,
      };
    }

    if (parsed.type === 'message_stop') {
      return { done: true };
    }

    return null;
  },
};
