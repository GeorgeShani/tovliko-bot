import type { LanguageModelUsage } from 'ai';
import type { AiConfig } from '@/ai/config.js';

/**
 * Estimated cost in micro-USD from the configurable price table. Prices are
 * USD per million tokens, so tokens × price is already micro-USD. Provider
 * billing remains the authoritative cost source.
 */
export function estimateCostMicroUsd(
  config: Pick<AiConfig, 'pricing' | 'fallbackPrice'>,
  model: string,
  usage: Pick<LanguageModelUsage, 'inputTokens' | 'outputTokens' | 'inputTokenDetails'> | undefined,
): number {
  if (!usage) return 0;
  const price = config.pricing[model] ?? config.fallbackPrice;
  const input = usage.inputTokens ?? 0;
  const cached = Math.min(usage.inputTokenDetails.cacheReadTokens ?? 0, input);
  const output = usage.outputTokens ?? 0;
  const cachedRate = price.cachedInputPerMTok ?? price.inputPerMTok;
  return Math.ceil(
    (input - cached) * price.inputPerMTok + cached * cachedRate + output * price.outputPerMTok,
  );
}
