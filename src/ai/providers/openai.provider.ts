import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel, ToolSet } from 'ai';
import type { AiConfig } from '@/ai/config.js';

export type ModelKey = 'assistant' | 'giftAdvisor' | 'structured';

export interface AiModels {
  models: Record<ModelKey, LanguageModel>;
  /** Model ids, for usage records (never hard-coded in business logic). */
  ids: Record<ModelKey, string>;
  /** Provider-hosted web search, restricted to read-only searching. */
  webSearchTools: () => ToolSet;
}

/**
 * Centralized OpenAI model configuration (PLAN.md §19). Throws if AI is
 * enabled but credentials or model ids are missing, so misconfiguration is
 * caught at startup rather than on the first user request.
 */
export function createAiModels(config: AiConfig): AiModels {
  const { openAiApiKey, models } = config;
  if (!openAiApiKey) throw new Error('OPENAI_API_KEY is required when AI is enabled');
  for (const [key, id] of Object.entries(models)) {
    if (!id) throw new Error(`Model id for "${key}" is not configured`);
  }
  const openai = createOpenAI({ apiKey: openAiApiKey });
  return {
    models: {
      assistant: openai(models.assistant),
      giftAdvisor: openai(models.giftAdvisor),
      structured: openai(models.structured),
    },
    ids: { ...models },
    webSearchTools: () => ({ web_search: openai.tools.webSearch({ searchContextSize: 'low' }) }),
  };
}
