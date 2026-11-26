import type { EventRow } from '@/database/schema/index.js';
import { formatDateIn, t, type Locale } from '@/i18n/index.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget } from '@/shared/money.js';
import type { ButtonView, MessageView } from '@/modules/dashboards/chat-gateway.js';
import type { ExclusionView } from '@/modules/exclusions/exclusions.service.js';
import { isActiveStatus, isEditableStatus } from '@/modules/events/event-lifecycle.js';

export const PANEL_ACTIONS = [
  'open',
  'close',
  'reopen',
  'cancel',
  'cancelyes',
  'complete',
  'completeyes',
  'archive',
  'archiveyes',
  'next',
  'edit',
  'people',
  'excl',
  'exadd',
  'draw',
  'toggle_ai',
  'toggle_web',
  'toggle_anon',
  'toggle_rec',
  'toggle_prev',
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

/*
 * Exclusion editing (private chat, organizer only; the service re-checks):
 *   x1:<participantId>               first person picked
 *   x2:<participantId>               second person picked
 *   xd:(both|one)                    direction; the picks live in the session
 *   xr:<eventId>:<version>:<index>   remove rule #index of the list shown at that version
 */
export const EXCLUSION_PATTERNS = {
  first: /^x1:([0-9a-f-]{36})$/,
  second: /^x2:([0-9a-f-]{36})$/,
  direction: /^xd:(both|one)$/,
  remove: /^xr:([0-9a-f-]{36}):(\d+):(\d{1,3})$/,
} as const;

/** Aggregate numbers only; never identities. */
export interface PanelStats {
  participants: number;
  privateChatReady: number;
  /** After the draw: how many gifts are bought / delivered / received (counts only). */
  gifts?: { purchased: number; delivered: number; received: number };
}

/** What the bot can offer organizers for AI, given server-side configuration. */
export interface PanelAiOptions {
  /** AI is configured and switched on for the whole bot. */
  available: boolean;
  /** Web research is switched on for the whole bot. */
  webAvailable: boolean;
}

export interface PanelOptions {
  locale?: Locale;
  /** Number of exclusion rules (shown before the draw). */
  exclusions?: number;
}

function summary(event: EventRow, locale: Locale): string[] {
  const m = t(locale);
  return [
    `🎄 <b>${escapeHtml(event.name)}</b>`,
    m.event.status(m.status[event.status]),
    m.event.budget(
      escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency)),
    ),
    m.event.registrationCloses(formatDateIn(locale, event.registrationDeadline, event.timezone)),
    m.event.exchange(formatDateIn(locale, event.exchangeDate, event.timezone)),
    m.event.participantLimit(String(event.maxParticipants ?? m.common.none)),
  ];
}

function button(event: EventRow, text: string, action: PanelAction): ButtonView {
  return { text, callbackData: panelCallback(event, action) };
}

/** Organizer management panel (private chat). */
export function renderPanel(
  event: EventRow,
  stats?: PanelStats,
  ai?: PanelAiOptions,
  options: PanelOptions = {},
): MessageView {
  const locale = options.locale ?? 'en';
  const m = t(locale);
  const p = m.panel;
  const onOff = (v: boolean) => (v ? m.common.on : m.common.off);
  const beforeDraw = isEditableStatus(event.status);
  const text = [
    p.title,
    '',
    ...summary(event, locale),
    ...(stats
      ? [
          m.event.participants(String(stats.participants)),
          p.chatsConnected(stats.privateChatReady, stats.participants),
          ...(stats.gifts
            ? [
                p.giftsBought(stats.gifts.purchased, stats.participants),
                p.giftsDelivered(stats.gifts.delivered, stats.participants),
                p.giftsReceived(stats.gifts.received, stats.participants),
              ]
            : []),
        ]
      : []),
    ...(beforeDraw && options.exclusions !== undefined
      ? [p.exclusionsCount(options.exclusions)]
      : []),
    ...(beforeDraw && event.previousEventId
      ? [p.previousYear(onOff(event.excludePreviousRecipients))]
      : []),
    p.anonymous(onOff(event.anonymousMessagingEnabled)),
    ...(ai?.available
      ? [
          p.ai(onOff(event.aiEnabled)),
          ...(ai.webAvailable ? [p.web(onOff(event.aiWebSearchEnabled))] : []),
        ]
      : []),
    p.recurring(onOff(event.recurring)),
  ].join('\n');

  const buttons: ButtonView[][] = [];
  if (event.status === 'DRAFT') buttons.push([button(event, p.open, 'open')]);
  if (event.status === 'REGISTRATION_OPEN') buttons.push([button(event, p.close, 'close')]);
  if (event.status === 'REGISTRATION_CLOSED') buttons.push([button(event, p.reopen, 'reopen')]);
  if (event.status === 'REGISTRATION_OPEN' || event.status === 'REGISTRATION_CLOSED') {
    buttons.push([button(event, p.draw, 'draw')]);
  }
  if (event.status !== 'DRAFT' && isActiveStatus(event.status)) {
    buttons.push([button(event, p.people, 'people')]);
  }
  if (beforeDraw) {
    buttons.push([button(event, p.exclusions, 'excl')]);
    if (event.previousEventId) {
      buttons.push([
        button(event, event.excludePreviousRecipients ? p.prevOff : p.prevOn, 'toggle_prev'),
      ]);
    }
  }
  if (isActiveStatus(event.status)) {
    buttons.push([
      button(event, event.anonymousMessagingEnabled ? p.anonOff : p.anonOn, 'toggle_anon'),
    ]);
  }
  if (ai?.available && isActiveStatus(event.status)) {
    buttons.push([button(event, event.aiEnabled ? p.aiOff : p.aiOn, 'toggle_ai')]);
    if (ai.webAvailable && event.aiEnabled) {
      buttons.push([button(event, event.aiWebSearchEnabled ? p.webOff : p.webOn, 'toggle_web')]);
    }
  }
  if (event.status !== 'CANCELLED' && event.status !== 'ARCHIVED') {
    buttons.push([button(event, event.recurring ? p.recurringOff : p.recurringOn, 'toggle_rec')]);
  }
  if (event.status === 'DRAW_COMPLETED') buttons.push([button(event, p.complete, 'complete')]);
  if (event.status === 'COMPLETED' || event.status === 'ARCHIVED') {
    buttons.push([button(event, p.nextEdition, 'next')]);
  }
  if (event.status === 'COMPLETED' || event.status === 'CANCELLED') {
    buttons.push([button(event, p.archive, 'archive')]);
  }
  if (beforeDraw) {
    buttons.push([button(event, p.edit, 'edit')]);
    buttons.push([button(event, p.cancelEvent, 'cancel')]);
  }
  return { text, buttons };
}

export function renderEditMenu(event: EventRow, locale: Locale = 'en'): MessageView {
  const m = t(locale);
  const p = m.panel;
  return {
    text: [p.editTitle, '', ...summary(event, locale)].join('\n'),
    buttons: [
      [button(event, p.fieldName, 'ef_name'), button(event, p.fieldBudget, 'ef_budget')],
      [
        button(event, p.fieldDeadline, 'ef_deadline'),
        button(event, p.fieldExchange, 'ef_exchange'),
      ],
      [button(event, p.fieldMax, 'ef_max')],
      [button(event, m.common.back, 'back')],
    ],
  };
}

function confirmView(
  event: EventRow,
  text: string,
  yes: string,
  yesAction: PanelAction,
  no: string,
): MessageView {
  return { text, buttons: [[button(event, yes, yesAction), button(event, no, 'back')]] };
}

export function renderCancelConfirm(event: EventRow, locale: Locale = 'en'): MessageView {
  const p = t(locale).panel;
  return confirmView(
    event,
    p.cancelConfirm(escapeHtml(event.name)),
    p.cancelYes,
    'cancelyes',
    p.keepIt,
  );
}

export function renderCompleteConfirm(event: EventRow, locale: Locale = 'en'): MessageView {
  const p = t(locale).panel;
  return confirmView(
    event,
    p.completeConfirm(escapeHtml(event.name)),
    p.completeYes,
    'completeyes',
    p.notYet,
  );
}

export function renderArchiveConfirm(event: EventRow, locale: Locale = 'en'): MessageView {
  const p = t(locale).panel;
  return confirmView(
    event,
    p.archiveConfirm(escapeHtml(event.name)),
    p.archiveYes,
    'archiveyes',
    p.notYet,
  );
}

/** Organizer's participant list with per-person removal before the draw. */
export function renderParticipantsMenu(
  event: EventRow,
  people: { participantId: string; firstName: string }[],
  locale: Locale = 'en',
): MessageView {
  const m = t(locale);
  const canRemove = event.status === 'REGISTRATION_OPEN' || event.status === 'REGISTRATION_CLOSED';
  const shown = people.slice(0, 25);
  const lines = shown.map((p, i) => `${i + 1}. ${escapeHtml(p.firstName)}`);
  const more = people.length - shown.length;
  const text = [
    m.panel.peopleTitle(people.length),
    '',
    ...(lines.length > 0 ? lines : [m.panel.nobodyYet]),
    ...(more > 0 ? [m.common.andMore(more)] : []),
    ...(canRemove && lines.length > 0 ? ['', m.panel.tapToRemove] : []),
  ].join('\n');
  const buttons: ButtonView[][] = canRemove
    ? shown.map((p) => [
        { text: `❌ ${p.firstName.slice(0, 30)}`, callbackData: `pr:${p.participantId}:rm` },
      ])
    : [];
  buttons.push([button(event, m.common.back, 'back')]);
  return { text, buttons };
}

/** The organizer's exclusion rules, each removable with one tap. */
export function renderExclusions(
  event: EventRow,
  rules: ExclusionView[],
  locale: Locale = 'en',
): MessageView {
  const m = t(locale);
  const x = m.exclusions;
  const label = (r: ExclusionView) =>
    r.mutual ? x.mutual(r.aName, r.bName) : x.oneWay(r.aName, r.bName);
  const shown = rules.slice(0, 30);
  const text = [
    x.title,
    '',
    x.intro,
    '',
    ...(shown.length > 0 ? shown.map((r) => `• ${escapeHtml(label(r))}`) : [x.none]),
    ...(event.previousEventId && event.excludePreviousRecipients ? ['', x.previousYearNote] : []),
    ...(shown.length > 0 ? ['', x.removeHint] : []),
  ].join('\n');
  const buttons: ButtonView[][] = shown.map((r, i) => [
    {
      text: `🗑 ${label(r).slice(0, 40)}`,
      callbackData: `xr:${event.id}:${event.version}:${i}`,
    },
  ]);
  buttons.push([button(event, x.add, 'exadd')]);
  buttons.push([button(event, m.common.back, 'back')]);
  return { text, buttons };
}

/** Pick a participant for a new exclusion (step 1 or 2). */
export function renderExclusionPicker(
  event: EventRow,
  people: { participantId: string; firstName: string }[],
  step: 'first' | 'second',
  locale: Locale = 'en',
  firstName?: string,
): MessageView {
  const m = t(locale);
  const prefix = step === 'first' ? 'x1' : 'x2';
  return {
    text:
      step === 'first'
        ? m.exclusions.pickFirst
        : m.exclusions.pickSecond(escapeHtml(firstName ?? '')),
    buttons: [
      ...people
        .slice(0, 40)
        .map((p) => [
          { text: p.firstName.slice(0, 40), callbackData: `${prefix}:${p.participantId}` },
        ]),
      [button(event, m.common.back, 'excl')],
    ],
  };
}

export function renderExclusionDirection(
  event: EventRow,
  a: string,
  b: string,
  locale: Locale = 'en',
): MessageView {
  const m = t(locale);
  return {
    text: m.exclusions.pickDirection,
    buttons: [
      [{ text: m.exclusions.both(a, b).slice(0, 60), callbackData: 'xd:both' }],
      [{ text: m.exclusions.oneWayButton(a, b).slice(0, 60), callbackData: 'xd:one' }],
      [button(event, m.common.back, 'excl')],
    ],
  };
}
