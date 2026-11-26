import type { AdvisorResult } from '@/ai/gift-advisor/gift-advisor.service.js';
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
  options: { webAvailable: boolean },
): MessageView {
  const lines = ['☃️ <b>I have a few ideas!</b>', ''];
  result.recommendations.forEach((rec, i) => {
    const price =
      rec.estimatedPriceMinMinor === rec.estimatedPriceMaxMinor
        ? `${formatMinor(rec.estimatedPriceMinMinor)}`
        : `${formatMinor(rec.estimatedPriceMinMinor)}–${formatMinor(rec.estimatedPriceMaxMinor)}`;
    lines.push(`${i + 1}. <b>${escapeHtml(rec.title)}</b>`);
    lines.push(`   Estimated price: ${price} ${escapeHtml(rec.currency)}`);
    if (rec.description) lines.push(`   ${escapeHtml(rec.description)}`);
    if (rec.reason) lines.push(`   <i>${escapeHtml(rec.reason)}</i>`);
    if (rec.productUrl) lines.push(`   🔗 ${escapeHtml(rec.productUrl)}`);
    lines.push('');
  });
  lines.push('Prices are estimates, not verified prices.');
  if (!result.usedRecipientData) {
    lines.push('Your recipient has not shared preferences with AI, so these ideas are general.');
  }
  if (result.sources.length > 0) {
    const when = result.sources[0]!.retrievedAt.slice(0, 16).replace('T', ' ');
    lines.push('', `Sources (retrieved ${when} UTC):`);
    for (const s of result.sources.slice(0, 6)) lines.push(`• ${escapeHtml(s.url)}`);
  }

  const buttons = [
    [
      { text: '🔄 More Ideas', callbackData: giftAdvisorCallback(eventId, 'more') },
      { text: '💸 Cheaper Options', callbackData: giftAdvisorCallback(eventId, 'cheap') },
    ],
    [{ text: '🎁 More Creative Ideas', callbackData: giftAdvisorCallback(eventId, 'creative') }],
    ...(options.webAvailable
      ? [[{ text: '🔎 Find Actual Products', callbackData: giftAdvisorCallback(eventId, 'web') }]]
      : []),
    [{ text: '⬅️ Back', callbackData: `my:${eventId}` }],
  ];
  return { text: lines.join('\n'), buttons };
}
