import type { EventRow, UserRow } from '@/database/schema/index.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget } from '@/shared/money.js';
import { formatDate } from '@/shared/time.js';
import type { EventStatus } from '@/modules/events/event-lifecycle.js';
import type { ButtonView, MessageView } from '@/modules/dashboards/chat-gateway.js';

const STATUS_LABEL: Record<EventStatus, string> = {
  DRAFT: 'Draft ✏️',
  REGISTRATION_OPEN: 'Registration open 🟢',
  REGISTRATION_CLOSED: 'Registration closed 🔒',
  DRAW_COMPLETED: 'Names distributed 🎉',
  COMPLETED: 'Completed ✅',
  CANCELLED: 'Cancelled ❌',
  ARCHIVED: 'Archived 📦',
};

export function manageLink(botUsername: string, eventId: string): string {
  return `https://t.me/${botUsername}?start=manage_${eventId}`;
}

/** Group dashboard callback data: `<kind>:<eventId>` (well under Telegram's 64 bytes). */
export const GROUP_CALLBACK_PATTERN = /^(jn|lv|ps|pv|rv|dr):([0-9a-f-]{36})$/;
export type GroupAction = 'jn' | 'lv' | 'ps' | 'pv' | 'rv' | 'dr';

function dashboardButtons(event: EventRow, botUsername: string): ButtonView[][] {
  const cb = (text: string, kind: GroupAction): ButtonView => ({
    text,
    callbackData: `${kind}:${event.id}`,
  });
  const settings: ButtonView = {
    text: '⚙️ Event Settings',
    url: manageLink(botUsername, event.id),
  };

  switch (event.status) {
    case 'DRAFT':
      return [[settings]];
    case 'REGISTRATION_OPEN':
      return [
        [cb('🎁 Join', 'jn'), cb('🚪 Leave', 'lv')],
        [cb('👥 Participants', 'ps'), cb('💬 Open Private Space', 'pv')],
        [cb('🎲 Give Out the Names', 'dr')],
        [settings],
      ];
    case 'REGISTRATION_CLOSED':
      return [
        [cb('🚪 Leave', 'lv')],
        [cb('👥 Participants', 'ps'), cb('💬 Open Private Space', 'pv')],
        [cb('🎲 Give Out the Names', 'dr')],
        [settings],
      ];
    case 'DRAW_COMPLETED':
      return [
        [cb('🎁 Reveal My Recipient', 'rv')],
        [cb('👥 Participants', 'ps'), cb('💬 Open Private Space', 'pv')],
        [settings],
      ];
    default:
      return []; // COMPLETED, CANCELLED, ARCHIVED
  }
}

/** Pure rendering of the group dashboard (PLAN.md §11). */
export function renderDashboard(input: {
  event: EventRow;
  organizer: Pick<UserRow, 'firstName'>;
  participantCount: number;
  botUsername: string;
}): MessageView {
  const { event, organizer, participantCount, botUsername } = input;
  const tz = event.timezone;
  const limit = event.maxParticipants ? ` / ${event.maxParticipants}` : '';
  const lines = [
    `🎄 <b>${escapeHtml(event.name)}</b>`,
    ...(event.description ? ['', escapeHtml(event.description)] : []),
    '',
    `Organizer: ${escapeHtml(organizer.firstName)}`,
    `Budget: ${escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency))}`,
    `Registration closes: ${formatDate(event.registrationDeadline, tz)}`,
    `Gift exchange: ${formatDate(event.exchangeDate, tz)}`,
    `Participants: ${participantCount}${limit}`,
    `Status: ${STATUS_LABEL[event.status]}`,
  ];
  return { text: lines.join('\n'), buttons: dashboardButtons(event, botUsername) };
}
