import type { AdvisorResult } from '@/ai/gift-advisor/gift-advisor.service.js';
import { t, type Locale } from '@/i18n/index.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import { escapeHtml } from '@/shared/html.js';
import { formatMinor } from '@/shared/money.js';

/** Callback data: `ga:<eventId>:<mode>` (new | more | cheap | creative | web). */
export function giftAdvisorCallback(eventId: string, action: string): string {
  return `ga:${eventId}:${action}`;
}

/** Render recommendations (PLAN.md §21). Prices are always labelled as estimates. */
export function renderRecommendations(
  eventId: string,
  result: AdvisorResult,
  options: { webAvailable: boolean; locale?: Locale },
): MessageView {
  const m = t(options.locale ?? 'en');
  const a = m.ai;
  const lines = [a.ideasTitle, ''];
  result.recommendations.forEach((rec, i) => {
    const price =
      rec.estimatedPriceMinMinor === rec.estimatedPriceMaxMinor
        ? `${formatMinor(rec.estimatedPriceMinMinor)}`
        : `${formatMinor(rec.estimatedPriceMinMinor)}–${formatMinor(rec.estimatedPriceMaxMinor)}`;
    lines.push(`${i + 1}. <b>${escapeHtml(rec.title)}</b>`);
    lines.push(`   ${a.estimatedPrice(`${price} ${escapeHtml(rec.currency)}`)}`);
    if (rec.description) lines.push(`   ${escapeHtml(rec.description)}`);
    if (rec.reason) lines.push(`   <i>${escapeHtml(rec.reason)}</i>`);
    if (rec.productUrl) lines.push(`   🔗 ${escapeHtml(rec.productUrl)}`);
    lines.push('');
  });
  lines.push(a.estimatesNote);
  if (!result.usedRecipientData) lines.push(a.generalIdeas);
  if (result.sources.length > 0) {
    const when = result.sources[0]!.retrievedAt.slice(0, 16).replace('T', ' ');
    lines.push('', a.sources(when));
    for (const s of result.sources.slice(0, 6)) lines.push(`• ${escapeHtml(s.url)}`);
  }

  const buttons = [
    [
      { text: a.moreIdeas, callbackData: giftAdvisorCallback(eventId, 'more') },
      { text: a.cheaper, callbackData: giftAdvisorCallback(eventId, 'cheap') },
    ],
    [{ text: a.creative, callbackData: giftAdvisorCallback(eventId, 'creative') }],
    ...(options.webAvailable
      ? [[{ text: a.products, callbackData: giftAdvisorCallback(eventId, 'web') }]]
      : []),
    [{ text: m.common.back, callbackData: `my:${eventId}` }],
  ];
  return { text: lines.join('\n'), buttons };
}
