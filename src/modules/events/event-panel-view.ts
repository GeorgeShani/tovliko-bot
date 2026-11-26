import type { EventRow } from '@/database/schema/index.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget } from '@/shared/money.js';
import { formatDate } from '@/shared/time.js';
import type { ButtonView, MessageView } from '@/modules/dashboards/chat-gateway.js';
import {
  isActiveStatus,
  isEditableStatus,
  type EventStatus,
} from '@/modules/events/event-lifecycle.js';

export const PANEL_ACTIONS = [
  'open',
  'close',
  'reopen',
  'cancel',
  'cancelyes',
  'complete',
  'completeyes',
  'edit',
  'people',
  'draw',
  'toggle_ai',
  'toggle_web',
  'toggle_anon',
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

/** Organizer removing a participant: `pr:<participantId>:rm`. */
export const PARTICIPANT_REMOVE_PATTERN = /^pr:([0-9a-f-]{36}):rm$/;

/** Aggregate numbers only; never identities. */
export interface PanelStats {
  participants: number;
  privateChatReady: number;
  /** After the draw: how many gifts are bought / delivered / received (counts only). */
  gifts?: { purchased: number; delivered: number; received: number };
}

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
/** What the bot can offer organizers for AI, given server-side configuration. */
export interface PanelAiOptions {
  /** AI is configured and switched on for the whole bot. */
  available: boolean;
  /** Web research is switched on for the whole bot. */
  webAvailable: boolean;
}

export function renderPanel(event: EventRow, stats?: PanelStats, ai?: PanelAiOptions): MessageView {
  const text = [
    '⚙️ <b>Event settings</b>',
    '',
    ...summary(event),
    ...(stats
      ? [
          `Participants: ${stats.participants}`,
          `Private chats connected: ${stats.privateChatReady}/${stats.participants}`,
          ...(stats.gifts
            ? [
                `Gifts bought: ${stats.gifts.purchased}/${stats.participants}`,
                `Gifts delivered: ${stats.gifts.delivered}/${stats.participants}`,
                `Gifts received: ${stats.gifts.received}/${stats.participants}`,
              ]
            : []),
        ]
      : []),
    `Anonymous messages: ${event.anonymousMessagingEnabled ? 'on' : 'off'}`,
    ...(ai?.available
      ? [
          `AI features: ${event.aiEnabled ? 'on' : 'off'}`,
          ...(ai.webAvailable
            ? [`Web research for gift ideas: ${event.aiWebSearchEnabled ? 'on' : 'off'}`]
            : []),
        ]
      : []),
  ].join('\n');
  const buttons: ButtonView[][] = [];
  if (event.status === 'DRAFT') buttons.push([button(event, '▶️ Open registration', 'open')]);
  if (event.status === 'REGISTRATION_OPEN') {
    buttons.push([button(event, '⏸ Close registration', 'close')]);
  }
  if (event.status === 'REGISTRATION_CLOSED') {
    buttons.push([button(event, '▶️ Reopen registration', 'reopen')]);
  }
  if (event.status === 'REGISTRATION_OPEN' || event.status === 'REGISTRATION_CLOSED') {
    buttons.push([button(event, '🎲 Give Out the Names', 'draw')]);
  }
  if (event.status !== 'DRAFT' && isActiveStatus(event.status)) {
    buttons.push([button(event, '👥 Participants', 'people')]);
  }
  if (isActiveStatus(event.status)) {
    buttons.push([
      button(
        event,
        event.anonymousMessagingEnabled
          ? '💬 Turn anonymous messages off'
          : '💬 Turn anonymous messages on',
        'toggle_anon',
      ),
    ]);
  }
  if (ai?.available && isActiveStatus(event.status)) {
    buttons.push([
      button(event, event.aiEnabled ? '🤖 Turn AI off' : '🤖 Turn AI on', 'toggle_ai'),
    ]);
    if (ai.webAvailable && event.aiEnabled) {
      buttons.push([
        button(
          event,
          event.aiWebSearchEnabled ? '🔎 Turn web research off' : '🔎 Turn web research on',
          'toggle_web',
        ),
      ]);
    }
  }
  if (event.status === 'DRAW_COMPLETED') {
    buttons.push([button(event, '✅ Mark event completed', 'complete')]);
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

export function renderCompleteConfirm(event: EventRow): MessageView {
  return {
    text: `Mark <b>${escapeHtml(event.name)}</b> as completed? Reminders stop and the group is told the exchange is over. (It completes by itself a week after the exchange date.)`,
    buttons: [
      [button(event, '✅ Yes, complete it', 'completeyes'), button(event, 'Not yet', 'back')],
    ],
  };
}

/** Organizer's participant list with per-person removal before the draw. */
export function renderParticipantsMenu(
  event: EventRow,
  people: { participantId: string; firstName: string }[],
): MessageView {
  const canRemove = event.status === 'REGISTRATION_OPEN' || event.status === 'REGISTRATION_CLOSED';
  const shown = people.slice(0, 25);
  const lines = shown.map((p, i) => `${i + 1}. ${escapeHtml(p.firstName)}`);
  const more = people.length - shown.length;
  const text = [
    `👥 <b>Participants (${people.length})</b>`,
    '',
    ...(lines.length > 0 ? lines : ['Nobody has joined yet.']),
    ...(more > 0 ? [`…and ${more} more`] : []),
    ...(canRemove && lines.length > 0 ? ['', 'Tap a name to remove that person.'] : []),
  ].join('\n');
  const buttons: ButtonView[][] = canRemove
    ? shown.map((p) => [
        { text: `❌ ${p.firstName.slice(0, 30)}`, callbackData: `pr:${p.participantId}:rm` },
      ])
    : [];
  buttons.push([button(event, '⬅️ Back', 'back')]);
  return { text, buttons };
}
