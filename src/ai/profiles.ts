import type { ModelKey } from '@/ai/providers/openai.provider.js';
import {
  BASE_PROMPT,
  EVENT_SETUP_PROMPT,
  GENERAL_PROMPT,
  GIFT_ADVISOR_PROMPT,
  ORGANIZER_PROMPT,
  PUBLIC_GROUP_PROMPT,
  SUMMARIZER_PROMPT,
  MESSAGING_PROMPT,
  WISHLIST_PROMPT,
} from '@/ai/prompts/base.prompt.js';
import type { AiAssistantType } from '@/database/schema/index.js';

export type ProfileId =
  | 'GENERAL'
  | 'ORGANIZER'
  | 'PUBLIC_GROUP'
  | 'GIFT_ADVISOR'
  | 'WISHLIST'
  | 'EVENT_SETUP'
  | 'SUMMARIZER'
  | 'MESSAGING';

/**
 * A narrowly scoped assistant: its own prompt, model tier, and execution
 * limits. Profiles share one orchestration service (PLAN.md §19).
 */
export interface AiProfile {
  id: ProfileId;
  assistantType: AiAssistantType;
  model: ModelKey;
  prompt: string;
  maxOutputTokens: number;
  maxSteps: number;
}

export const PROFILES: Record<ProfileId, AiProfile> = {
  GENERAL: {
    id: 'GENERAL',
    assistantType: 'GENERAL',
    model: 'assistant',
    prompt: GENERAL_PROMPT,
    maxOutputTokens: 700,
    maxSteps: 5,
  },
  ORGANIZER: {
    id: 'ORGANIZER',
    assistantType: 'ORGANIZER',
    model: 'assistant',
    prompt: `${GENERAL_PROMPT}\n\n${ORGANIZER_PROMPT}`,
    maxOutputTokens: 700,
    maxSteps: 6,
  },
  PUBLIC_GROUP: {
    id: 'PUBLIC_GROUP',
    assistantType: 'GENERAL',
    model: 'assistant',
    prompt: PUBLIC_GROUP_PROMPT,
    maxOutputTokens: 400,
    maxSteps: 3,
  },
  GIFT_ADVISOR: {
    id: 'GIFT_ADVISOR',
    assistantType: 'GIFT_ADVISOR',
    model: 'giftAdvisor',
    prompt: GIFT_ADVISOR_PROMPT,
    maxOutputTokens: 1500,
    maxSteps: 1,
  },
  WISHLIST: {
    id: 'WISHLIST',
    assistantType: 'WISHLIST',
    model: 'structured',
    prompt: WISHLIST_PROMPT,
    maxOutputTokens: 800,
    maxSteps: 1,
  },
  EVENT_SETUP: {
    id: 'EVENT_SETUP',
    assistantType: 'ORGANIZER',
    model: 'structured',
    prompt: EVENT_SETUP_PROMPT,
    maxOutputTokens: 500,
    maxSteps: 1,
  },
  SUMMARIZER: {
    id: 'SUMMARIZER',
    assistantType: 'GENERAL',
    model: 'structured',
    prompt: SUMMARIZER_PROMPT,
    maxOutputTokens: 300,
    maxSteps: 1,
  },
  MESSAGING: {
    id: 'MESSAGING',
    assistantType: 'MESSAGING',
    model: 'structured',
    prompt: MESSAGING_PROMPT,
    maxOutputTokens: 400,
    maxSteps: 1,
  },
};

export function basePrompt(): string {
  return BASE_PROMPT;
}
