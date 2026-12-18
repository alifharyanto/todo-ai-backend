import type { AiApiFormat } from '../../../config/env.js';
import type { AiAdapter } from '../types.js';
import { anthropicAdapter } from './anthropic.js';
import { geminiAdapter } from './gemini.js';
import { mockAdapter } from './mock.js';
import { openaiAdapter } from './openai.js';

const ADAPTERS: Record<AiApiFormat, AiAdapter> = {
  openai: openaiAdapter,
  gemini: geminiAdapter,
  anthropic: anthropicAdapter,
  mock: mockAdapter,
};

export function getAiAdapter(format: AiApiFormat): AiAdapter {
  return ADAPTERS[format];
}
