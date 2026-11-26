import { t, type Locale } from '@/i18n/index.js';
import type { ParticipantSummary } from '@/modules/participants/participants.service.js';
import { escapeHtml } from '@/shared/html.js';

/** @deprecated use `t(locale).participants.joinedAlert` */
export const JOINED_ALERT = t('en').participants.joinedAlert;

/** Telegram limits callback alerts to 200 characters. */
const ALERT_LIMIT = 200;

/** Public participant list for the group (first names only). */
export function renderParticipantList(
  eventName: string,
  people: Pick<ParticipantSummary, 'firstName'>[],
  locale: Locale = 'en',
): string {
  const m = t(locale);
  const shown = people.slice(0, 50);
  const lines = shown.map((p, i) => `${i + 1}. ${escapeHtml(p.firstName)}`);
  const more = people.length - shown.length;
  return [
    m.participants.listTitle(escapeHtml(eventName), people.length),
    '',
    ...(lines.length > 0 ? lines : [m.participants.nobody]),
    ...(more > 0 ? [m.common.andMore(more)] : []),
  ].join('\n');
}

/** Compact plain-text list that fits a callback alert. */
export function participantsAlert(
  people: Pick<ParticipantSummary, 'firstName'>[],
  locale: Locale = 'en',
): string {
  if (people.length === 0) return t(locale).participants.alertNobody;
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
