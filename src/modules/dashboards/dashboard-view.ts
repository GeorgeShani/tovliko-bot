import type { EventRow, UserRow } from '@/database/schema/index.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget } from '@/shared/money.js';
import { formatDate } from '@/shared/time.js';
import type { EventStatus } from '@/modules/events/event-lifecycle.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';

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

/**
 * Pure rendering of the group dashboard (PLAN.md §11). Participant buttons
 * (Join/Leave/Participants/Wishlist) arrive with Milestone 3.
 */
export function renderDashboard(input: {
  event: EventRow;
  organizer: Pick<UserRow, 'firstName'>;
  participantCount: number;
  botUsername: string;
}): MessageView {
  const { event, organizer, participantCount, botUsername } = input;
  const tz = event.timezone;
  const lines = [
    `🎄 <b>${escapeHtml(event.name)}</b>`,
    ...(event.description ? ['', escapeHtml(event.description)] : []),
    '',
    `Organizer: ${escapeHtml(organizer.firstName)}`,
    `Budget: ${escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency))}`,
    `Registration closes: ${formatDate(event.registrationDeadline, tz)}`,
    `Gift exchange: ${formatDate(event.exchangeDate, tz)}`,
    `Participants: ${participantCount}`,
    `Status: ${STATUS_LABEL[event.status]}`,
  ];

  const isFinal =
    event.status === 'COMPLETED' || event.status === 'CANCELLED' || event.status === 'ARCHIVED';

  const buttons = isFinal
    ? []
    : [[{ text: '⚙️ Event Settings', url: manageLink(botUsername, event.id) }]];

  return { text: lines.join('\n'), buttons };
}
