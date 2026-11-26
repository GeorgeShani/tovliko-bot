import { z } from 'zod';
import type { Env } from '@/config/env.js';

const priceSchema = z.object({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cachedInputPerMTok: z.number().nonnegative().optional(),
});
const pricingTableSchema = z.record(z.string(), priceSchema);

export type ModelPrice = z.infer<typeof priceSchema>;

export interface AiConfig {
  enabled: boolean;
  openAiApiKey: string | undefined;
  /** Model ids come from the environment only, never from business logic. */
  models: { assistant: string; giftAdvisor: string; structured: string };
  limits: {
    maxInputTokens: number;
    maxOutputTokens: number;
    maxSteps: number;
    requestTimeoutMs: number;
    maxRequestsPerUserPerDay: number;
    maxRequestsPerEventPerDay: number;
    maxConcurrentRequests: number;
    monthlyBudgetUsd: number;
    maxWebSearchesPerUserPerDay: number;
  };
  webSearchEnabled: boolean;
  /** Send short, simple chat questions to the economical (structured) model. */
  economyRouting: boolean;
  conversationRetentionDays: number;
  historyMessages: number;
  summaryTriggerMessages: number;
  pendingActionTtlMs: number;
  pricing: Record<string, ModelPrice>;
  fallbackPrice: ModelPrice;
  adminTelegramIds: number[];
}

/** Translate validated environment variables into the AI module's configuration. */
export function buildAiConfig(env: Env): AiConfig {
  let pricing: Record<string, ModelPrice> = {};
  if (env.AI_PRICING_JSON) {
    let raw: unknown;
    try {
      raw = JSON.parse(env.AI_PRICING_JSON);
    } catch {
      throw new Error('AI_PRICING_JSON is not valid JSON');
    }
    const parsed = pricingTableSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`AI_PRICING_JSON is invalid: ${parsed.error.message}`);
    pricing = parsed.data;
  }

  return {
    enabled: env.AI_ENABLED,
    openAiApiKey: env.OPENAI_API_KEY,
    models: {
      assistant: env.AI_ASSISTANT_MODEL ?? '',
      giftAdvisor: env.AI_GIFT_MODEL ?? '',
      structured: env.AI_STRUCTURED_MODEL ?? '',
    },
    limits: {
      maxInputTokens: env.AI_MAX_INPUT_TOKENS,
      maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
      maxSteps: env.AI_MAX_STEPS,
      requestTimeoutMs: env.AI_REQUEST_TIMEOUT_MS,
      maxRequestsPerUserPerDay: env.AI_MAX_REQUESTS_PER_USER_PER_DAY,
      maxRequestsPerEventPerDay: env.AI_MAX_REQUESTS_PER_EVENT_PER_DAY,
      maxConcurrentRequests: env.AI_MAX_CONCURRENT_REQUESTS,
      monthlyBudgetUsd: env.AI_MONTHLY_BUDGET_USD,
      maxWebSearchesPerUserPerDay: env.AI_MAX_WEB_SEARCHES_PER_USER_PER_DAY,
    },
    webSearchEnabled: env.AI_WEB_SEARCH_ENABLED,
    economyRouting: env.AI_ECONOMY_ROUTING,
    conversationRetentionDays: env.AI_CONVERSATION_RETENTION_DAYS,
    historyMessages: env.AI_HISTORY_MESSAGES,
    summaryTriggerMessages: env.AI_SUMMARY_TRIGGER_MESSAGES,
    pendingActionTtlMs: env.AI_PENDING_ACTION_TTL_MINUTES * 60_000,
    pricing,
    fallbackPrice: {
      inputPerMTok: env.AI_FALLBACK_INPUT_USD_PER_MTOK,
      outputPerMTok: env.AI_FALLBACK_OUTPUT_USD_PER_MTOK,
    },
    adminTelegramIds: (env.ADMIN_TELEGRAM_IDS ?? '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  };
}
