import type { EventRow } from '@/database/schema/index.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget } from '@/shared/money.js';
import { formatDate } from '@/shared/time.js';
import type { ButtonView, MessageView } from '@/modules/dashboards/chat-gateway.js';
import { isEditableStatus, type EventStatus } from '@/modules/events/event-lifecycle.js';

export const PANEL_ACTIONS = [
  'open',
  'close',
  'reopen',
  'cancel',
  'cancelyes',
  'edit',
  'back',
  'ef_name',
  'ef_budget',
  'ef_deadline',
  'ef_exchange',
  'ef_max',
] as const;
export type PanelAction = (typeof PANEL_ACTIONS)[number];

/** Callback data: `ev:<eventId>:<version>:<action>`; the version blocks stale replays. */
export function panelCallback(
  event: Pick<EventRow, 'id' | 'version'>,
  action: PanelAction,
): string {
  return `ev:${event.id}:${event.version}:${action}`;
}

export const PANEL_CALLBACK_PATTERN = /^ev:([0-9a-f-]{36}):(\d+):([a-z_]+)$/;

const STATUS_LABEL: Record<EventStatus, string> = {
  DRAFT: 'Draft',
  REGISTRATION_OPEN: 'Registration open',
  REGISTRATION_CLOSED: 'Registration closed',
  DRAW_COMPLETED: 'Names distributed',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  ARCHIVED: 'Archived',
};

function summary(event: EventRow): string[] {
  return [
    `🎄 <b>${escapeHtml(event.name)}</b>`,
    `Status: ${STATUS_LABEL[event.status]}`,
    `Budget: ${escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency))}`,
    `Registration closes: ${formatDate(event.registrationDeadline, event.timezone)}`,
    `Gift exchange: ${formatDate(event.exchangeDate, event.timezone)}`,
    `Participant limit: ${event.maxParticipants ?? 'none'}`,
  ];
}

function button(event: EventRow, text: string, action: PanelAction): ButtonView {
  return { text, callbackData: panelCallback(event, action) };
}

/** Organizer management panel (private chat). */
export function renderPanel(event: EventRow): MessageView {
  const text = ['⚙️ <b>Event settings</b>', '', ...summary(event)].join('\n');
  const buttons: ButtonView[][] = [];
  if (event.status === 'DRAFT') buttons.push([button(event, '▶️ Open registration', 'open')]);
  if (event.status === 'REGISTRATION_OPEN') {
    buttons.push([button(event, '⏸ Close registration', 'close')]);
  }
  if (event.status === 'REGISTRATION_CLOSED') {
    buttons.push([button(event, '▶️ Reopen registration', 'reopen')]);
  }
  if (isEditableStatus(event.status)) {
    buttons.push([button(event, '✏️ Edit settings', 'edit')]);
    buttons.push([button(event, '❌ Cancel event', 'cancel')]);
  }
  return { text, buttons };
}

export function renderEditMenu(event: EventRow): MessageView {
  return {
    text: ['✏️ <b>What would you like to change?</b>', '', ...summary(event)].join('\n'),
    buttons: [
      [button(event, 'Name', 'ef_name'), button(event, 'Budget', 'ef_budget')],
      [
        button(event, 'Registration deadline', 'ef_deadline'),
        button(event, 'Exchange date', 'ef_exchange'),
      ],
      [button(event, 'Participant limit', 'ef_max')],
      [button(event, '⬅️ Back', 'back')],
    ],
  };
}

export function renderCancelConfirm(event: EventRow): MessageView {
  return {
    text: `Cancel <b>${escapeHtml(event.name)}</b>? This can't be undone.`,
    buttons: [
      [button(event, '❌ Yes, cancel event', 'cancelyes'), button(event, 'Keep it', 'back')],
    ],
  };
}
