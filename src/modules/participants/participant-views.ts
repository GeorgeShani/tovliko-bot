import type { EventRow } from '@/database/schema/index.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import type { ParticipantSummary } from '@/modules/participants/participants.service.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget } from '@/shared/money.js';
import { formatDate } from '@/shared/time.js';

export const JOINED_ALERT =
  "🎉 You're officially participating! Tap 💬 Open Private Space so I can reach you privately.";

/** Telegram limits callback alerts to 200 characters. */
const ALERT_LIMIT = 200;

/** Personal event space (PLAN.md §18); grows with later milestones. */
export function renderPersonalView(event: EventRow): MessageView {
  const tz = event.timezone;
  const state =
    event.status === 'DRAW_COMPLETED'
      ? 'The names have been distributed. 🎁'
      : event.status === 'CANCELLED'
        ? 'This event was cancelled.'
        : "You're in! The names haven't been drawn yet. 🤫";
  return {
    text: [
      '☃️ <b>Your Secret Santa Space</b>',
      '',
      `Event: ${escapeHtml(event.name)}`,
      `Budget: ${escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency))}`,
      `Gift exchange: ${formatDate(event.exchangeDate, tz)}`,
      '',
      state,
    ].join('\n'),
    buttons: [],
  };
}

/** Public participant list for the group (first names only). */
export function renderParticipantList(
  eventName: string,
  people: Pick<ParticipantSummary, 'firstName'>[],
): string {
  const shown = people.slice(0, 50);
  const lines = shown.map((p, i) => `${i + 1}. ${escapeHtml(p.firstName)}`);
  const more = people.length - shown.length;
  return [
    `👥 <b>${escapeHtml(eventName)}</b> — ${people.length} participant${people.length === 1 ? '' : 's'}`,
    '',
    ...(lines.length > 0 ? lines : ['Nobody has joined yet.']),
    ...(more > 0 ? [`…and ${more} more`] : []),
  ].join('\n');
}

/** Compact plain-text list that fits a callback alert. */
export function participantsAlert(people: Pick<ParticipantSummary, 'firstName'>[]): string {
  if (people.length === 0) return '👥 Nobody has joined yet.';
  const head = `👥 ${people.length}: `;
  let text = head;
  for (let i = 0; i < people.length; i++) {
    const piece = (i > 0 ? ', ' : '') + people[i]!.firstName;
    const remaining = people.length - i - 1;
    const tail = remaining > 0 ? ` …+${remaining}` : '';
    if ((text + piece + tail).length > ALERT_LIMIT) {
      return `${text.trimEnd()} …+${people.length - i}`.slice(0, ALERT_LIMIT);
    }
    text += piece;
  }
  return text;
}
