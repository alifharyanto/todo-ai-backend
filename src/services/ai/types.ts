import type { AiApiFormat } from '../../config/env.js';

export type AiTaskKind =
  | 'chat'
  | 'greetings'
  | 'title'
  | 'reminders'
  | 'analyze'
  | 'extract'
  | 'search_decide'
  | 'shortcuts'
  | 'movie_personalization';

export type AiPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data?: string; url?: string }
  | { type: 'file'; mimeType: string; name?: string; data: string };

export interface AiMessage {
  role: 'user' | 'assistant';
  content: string | AiPart[];
}

export interface AiGenerateInput {
  system?: string;
  messages: AiMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  responseFormat?: 'text' | 'json';
  fastMode?: boolean;
  /** Metadata internal HANYA untuk adapter mock; diabaikan oleh provider asli. */
  taskKind?: AiTaskKind;
}

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AiGenerateOutput {
  text: string;
  model: string;
  provider: string;
  finishReason: string;
  usage: AiUsage;
}

export type AiStreamEvent =
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      usage: AiUsage;
      finishReason: string;
      model: string;
      provider: string;
    };

export interface AiProviderConfig {
  format: AiApiFormat;
  endpoint: string;
  model: string;
  apiKey: string;
  apiVersion?: string;
  extraHeaders: Record<string, string>;
  timeoutMs: number;
  defaultTemperature: number;
  defaultMaxTokens: number;
}

export interface AiBuiltRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface AiStreamChunkResult {
  deltaText?: string;
  finishReason?: string;
  usage?: Partial<AiUsage>;
  done?: boolean;
}

export interface AiAdapter {
  readonly format: AiApiFormat;
  buildRequest(
    input: AiGenerateInput,
    cfg: AiProviderConfig,
    stream: boolean,
  ): AiBuiltRequest;
  parseResponse(json: unknown, cfg: AiProviderConfig): AiGenerateOutput;
  parseStreamChunk(dataLine: string, cfg: AiProviderConfig): AiStreamChunkResult | null;
}
