import type { Locale } from '@/i18n/index.js';
import { formatBudget } from '@/shared/money.js';

/**
 * The web research request (PLAN.md §21). It deliberately carries only
 * coarse, anonymous signals: interests (never free-text preferences,
 * restrictions, names or wishlist links), the budget and the market.
 */
export function researchRequest(input: {
  currency: string;
  budgetMin: number;
  budgetMax: number;
  interests: readonly string[];
  locale: Locale;
  avoidTitles: readonly string[];
}): { instructions: string; query: string } {
  // Shipping matters more than anything else: suggest what can arrive in time.
  const georgia = input.currency === 'GEL' || input.locale === 'ka';
  const market = georgia
    ? 'Prefer stores that sell and deliver in Georgia (Georgian online shops or international shops with delivery to Tbilisi).'
    : `Prefer stores that sell in ${input.currency} and deliver locally.`;
  const interests = input.interests
    .map((i) => i.replace(/[\r\n<>]/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 8);
  const avoid = input.avoidTitles.slice(0, 15);
  return {
    instructions: [
      'You are researching real, currently available gift products.',
      'Search the web, then list up to 8 candidate products with store, name, approximate price, and URL.',
      'Only report what you actually found; never invent stores, prices or links.',
      'Skip out-of-stock items, gift cards, and anything that needs an adult or age check.',
      market,
    ].join(' '),
    query: [
      `Find gift products within ${formatBudget(input.budgetMin, input.budgetMax, input.currency)}`,
      `for a person with these (anonymous) interests: ${interests.join(', ') || 'general'}.`,
      ...(avoid.length > 0 ? [`Avoid products similar to: ${avoid.join('; ')}.`] : []),
    ].join(' '),
  };
}

const normalize = (title: string) =>
  title
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Drop ideas the giver has already seen (and duplicates within one answer). */
export function withoutRepeats<T extends { title: string }>(
  recommendations: readonly T[],
  previousTitles: readonly string[],
): T[] {
  const seen = new Set(previousTitles.map(normalize));
  const out: T[] = [];
  for (const rec of recommendations) {
    const key = normalize(rec.title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(rec);
  }
  return out;
}
