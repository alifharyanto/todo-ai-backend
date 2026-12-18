import type { AiApiFormat } from '../../../config/env';
import type { AiAdapter } from '../types';
import { anthropicAdapter } from './anthropic';
import { geminiAdapter } from './gemini';
import { mockAdapter } from './mock';
import { openaiAdapter } from './openai';

const ADAPTERS: Record<AiApiFormat, AiAdapter> = {
  openai: openaiAdapter,
  gemini: geminiAdapter,
  anthropic: anthropicAdapter,
  mock: mockAdapter,
};

export function getAiAdapter(format: AiApiFormat): AiAdapter {
  return ADAPTERS[format];
}
