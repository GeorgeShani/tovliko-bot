import type { GiftRecommendation, RawGiftRecommendations } from '@/ai/schemas/index.js';

export const MAX_RECOMMENDATIONS = 5;

export interface ValidationRules {
  /** Strict upper bound for an item's maximum estimated price, in minor units. */
  budgetMaxMinor: number;
  currency: string;
  /** Product links are only kept when they were actually found by web research. */
  allowedUrls: ReadonlySet<string>;
}

/** Normalize for comparison: scheme/host case and a trailing slash do not matter. */
export function normalizeUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    url.hash = '';
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  } catch {
    return null;
  }
}

const clip = (text: string, max: number) => text.trim().replace(/\s+/g, ' ').slice(0, max);

/**
 * Enforce the application's rules on model output (PLAN.md §21): budget,
 * currency, sane prices, no fabricated links, no duplicates, at most five.
 * Anything that breaks a rule is dropped, never "fixed up" silently.
 */
export function validateRecommendations(
  raw: RawGiftRecommendations['recommendations'],
  rules: ValidationRules,
): GiftRecommendation[] {
  const seen = new Set<string>();
  const result: GiftRecommendation[] = [];
  for (const item of raw) {
    const title = clip(item.title, 120);
    if (!title || seen.has(title.toLowerCase())) continue;

    const currency = item.currency.trim().toUpperCase();
    if (currency !== rules.currency) continue;

    let min = item.estimatedPriceMinMinor;
    let max = item.estimatedPriceMaxMinor;
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < 0) continue;
    if (min > max) [min, max] = [max, min];
    if (max > rules.budgetMaxMinor) continue; // strict budget

    const normalized = item.productUrl ? normalizeUrl(item.productUrl) : null;
    const productUrl =
      normalized && rules.allowedUrls.has(normalized) ? item.productUrl!.trim() : null;

    seen.add(title.toLowerCase());
    result.push({
      title,
      description: clip(item.description, 300),
      reason: clip(item.reason, 300),
      estimatedPriceMinMinor: min,
      estimatedPriceMaxMinor: max,
      currency,
      category: clip(item.category, 40) || 'General',
      confidence: item.confidence,
      productUrl,
    });
    if (result.length === MAX_RECOMMENDATIONS) break;
  }
  return result;
}
