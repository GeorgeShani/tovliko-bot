import type { ParticipantSummary } from '@/modules/participants/participants.service.js';
import { escapeHtml } from '@/shared/html.js';

export const JOINED_ALERT =
  "🎉 You're officially participating! Tap 💬 Open Private Space so I can reach you privately.";

/** Telegram limits callback alerts to 200 characters. */
const ALERT_LIMIT = 200;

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
