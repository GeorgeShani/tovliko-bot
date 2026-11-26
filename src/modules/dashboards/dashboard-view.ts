import type { EventRow, UserRow } from '@/database/schema/index.js';
import { formatDateIn, t, type Locale } from '@/i18n/index.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget } from '@/shared/money.js';
import type { ButtonView, MessageView } from '@/modules/dashboards/chat-gateway.js';

export function manageLink(botUsername: string, eventId: string): string {
  return `https://t.me/${botUsername}?start=manage_${eventId}`;
}

/** Group dashboard callback data: `<kind>:<eventId>` (well under Telegram's 64 bytes). */
export const GROUP_CALLBACK_PATTERN = /^(jn|lv|ps|pv|rv|dr):([0-9a-f-]{36})$/;
export type GroupAction = 'jn' | 'lv' | 'ps' | 'pv' | 'rv' | 'dr';

function dashboardButtons(event: EventRow, botUsername: string, locale: Locale): ButtonView[][] {
  const m = t(locale).dashboard;
  const cb = (text: string, kind: GroupAction): ButtonView => ({
    text,
    callbackData: `${kind}:${event.id}`,
  });
  const settings: ButtonView = { text: m.settings, url: manageLink(botUsername, event.id) };

  switch (event.status) {
    case 'DRAFT':
      return [[settings]];
    case 'REGISTRATION_OPEN':
      return [
        [cb(m.join, 'jn'), cb(m.leave, 'lv')],
        [cb(m.participants, 'ps'), cb(m.privateSpace, 'pv')],
        [cb(m.draw, 'dr')],
        [settings],
      ];
    case 'REGISTRATION_CLOSED':
      return [
        [cb(m.leave, 'lv')],
        [cb(m.participants, 'ps'), cb(m.privateSpace, 'pv')],
        [cb(m.draw, 'dr')],
        [settings],
      ];
    case 'DRAW_COMPLETED':
      return [
        [cb(m.reveal, 'rv')],
        [cb(m.participants, 'ps'), cb(m.privateSpace, 'pv')],
        [settings],
      ];
    default:
      return []; // COMPLETED, CANCELLED, ARCHIVED
  }
}

/** Pure rendering of the group dashboard (PLAN.md §11), in the group's language. */
export function renderDashboard(input: {
  event: EventRow;
  organizer: Pick<UserRow, 'firstName'>;
  participantCount: number;
  botUsername: string;
  locale?: Locale;
}): MessageView {
  const { event, organizer, participantCount, botUsername } = input;
  const locale = input.locale ?? 'en';
  const m = t(locale);
  const tz = event.timezone;
  const limit = event.maxParticipants ? ` / ${event.maxParticipants}` : '';
  const lines = [
    `🎄 <b>${escapeHtml(event.name)}</b>`,
    ...(event.description ? ['', escapeHtml(event.description)] : []),
    '',
    m.event.organizer(escapeHtml(organizer.firstName)),
    m.event.budget(
      escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency)),
    ),
    m.event.registrationCloses(formatDateIn(locale, event.registrationDeadline, tz)),
    m.event.exchange(formatDateIn(locale, event.exchangeDate, tz)),
    m.event.participants(`${participantCount}${limit}`),
    m.event.status(m.statusIcon[event.status]),
  ];
  return { text: lines.join('\n'), buttons: dashboardButtons(event, botUsername, locale) };
}
