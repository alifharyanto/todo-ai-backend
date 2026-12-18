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

function toOpenAiContent(content: string | AiPart[]): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;

  return content.map((part) => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text };
    }
    if (part.type === 'image') {
      const url = part.url
        ? part.url
        : `data:${part.mimeType};base64,${part.data ?? ''}`;
      return {
        type: 'image_url',
        image_url: { url },
      };
    }
    return { type: 'text', text: '' };
  });
}

function resolveOpenAiUrl(endpoint: string): string {
  const cleaned = endpoint.replace(/\/+$/, '');
  if (cleaned.endsWith('/chat/completions')) {
    return cleaned;
  }
  return `${cleaned}/chat/completions`;
}

export const openaiAdapter: AiAdapter = {
  format: 'openai',

  buildRequest(input: AiGenerateInput, cfg: AiProviderConfig, stream: boolean): AiBuiltRequest {
    const safeMessages = normalizeMessagesAttachments(input.messages, {
      supportsImageUrl: true,
      supportsPdf: false,
    });

    const messages: Array<Record<string, unknown>> = [];
    if (input.system) {
      messages.push({ role: 'system', content: input.system });
    }
    for (const msg of safeMessages) {
      messages.push({
        role: msg.role,
        content: toOpenAiContent(msg.content),
      });
    }

    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      temperature: input.temperature ?? cfg.defaultTemperature,
      max_tokens: input.maxOutputTokens ?? cfg.defaultMaxTokens,
      stream,
    };

    if (stream) {
      body.stream_options = { include_usage: true };
    }

    // Model reasoning (seperti gpt-oss / deepseek-r1 / qwq) sering memicu json_validate_failed di Groq
    // bila response_format json_object dipaksakan; prompt & stripJsonFence di backend sudah menangani JSON-nya.
    const isReasoningModel = /gpt-oss|deepseek-r1|qwq/i.test(cfg.model);
    if (input.responseFormat === 'json' && !isReasoningModel) {
      body.response_format = { type: 'json_object' };
    }

    if (input.fastMode && /gpt-oss/i.test(cfg.model)) {
      body.reasoning_effort = 'low';
    }

    return {
      url: resolveOpenAiUrl(cfg.endpoint),
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        ...cfg.extraHeaders,
      },
      body,
    };
  },

  parseResponse(json: unknown, cfg: AiProviderConfig): AiGenerateOutput {
    const data = json as {
      model?: string;
      choices?: Array<{
        message?: { content?: string | null };
        finish_reason?: string | null;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };

    const rawText = data.choices?.[0]?.message?.content ?? '';
    const inputTokens = Number(data.usage?.prompt_tokens ?? 0);
    const outputTokens = Number(data.usage?.completion_tokens ?? 0);
    const totalTokens = Number(data.usage?.total_tokens ?? inputTokens + outputTokens);

    return {
      text: stripThinkBlocks(rawText),
      model: data.model ?? cfg.model,
      provider: 'openai',
      finishReason: data.choices?.[0]?.finish_reason ?? 'stop',
      usage: { inputTokens, outputTokens, totalTokens },
    };
  },

  parseStreamChunk(dataLine: string): AiStreamChunkResult | null {
    if (dataLine === '[DONE]') {
      return { done: true };
    }

    let parsed: {
      choices?: Array<{
        delta?: { content?: string | null };
        finish_reason?: string | null;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };

    try {
      parsed = JSON.parse(dataLine) as typeof parsed;
    } catch {
      return null;
    }

    const choice = parsed.choices?.[0];
    // Abaikan delta.reasoning_content dari model reasoning
    const deltaText =
      typeof choice?.delta?.content === 'string' ? choice.delta.content : undefined;
    const finishReason = choice?.finish_reason ?? undefined;

    const usage = parsed.usage
      ? {
          inputTokens: Number(parsed.usage.prompt_tokens ?? 0),
          outputTokens: Number(parsed.usage.completion_tokens ?? 0),
          totalTokens: Number(parsed.usage.total_tokens ?? 0),
        }
      : undefined;

    return { deltaText, finishReason, usage };
  },
};
