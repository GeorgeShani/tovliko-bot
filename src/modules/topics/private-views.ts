import type { EventRow, GiftStatus } from '@/database/schema/index.js';
import { formatDateIn, t, type Locale } from '@/i18n/index.js';
import type { ButtonView, MessageView } from '@/modules/dashboards/chat-gateway.js';
import { panelCallback } from '@/modules/events/event-panel-view.js';
import type { WishlistView } from '@/modules/wishlists/wishlists.service.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget, formatMinor } from '@/shared/money.js';

/*
 * Callback data used in private chats (all well under Telegram's 64 bytes):
 *   evs                    list my events ("Back to Events")
 *   my:<eventId>           open the private dashboard
 *   rv:<eventId>           reveal my recipient
 *   rw:<eventId>           recipient's wishlist
 *   wl:<eventId>:<action>  my wishlist (view | add | rmmenu | pref | restr | int)
 *   wi:<itemId>:rm         remove one of my wishlist items
 *   dc:<eventId>:<n>       organizer confirms the draw for n participants
 *   gs:<eventId>:<status>  gift status (giver: purchased | delivered | notpurchased; recipient: received)
 *   lang:<locale>          choose my language
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const PRIVATE_PATTERNS = {
  events: /^evs$/,
  open: new RegExp(`^my:(${UUID})$`),
  reveal: new RegExp(`^rv:(${UUID})$`),
  recipientWishlist: new RegExp(`^rw:(${UUID})$`),
  wishlist: new RegExp(`^wl:(${UUID}):(view|add|rmmenu|pref|restr|int|ai)$`),
  removeItem: new RegExp(`^wi:(${UUID}):rm$`),
  confirmDraw: new RegExp(`^dc:(${UUID}):(\\d{1,5})$`),
  giftStatus: new RegExp(`^gs:(${UUID}):(purchased|delivered|notpurchased|received)$`),
  giftAdvisor: new RegExp(`^ga:(${UUID}):(new|more|cheap|creative|web)$`),
  pendingAction: new RegExp(`^pa:(${UUID}):(ok|no)$`),
  aiSettings: /^ai:(yes|no|on|off|lang)$/,
  language: /^lang:(en|ka)$/,
} as const;

/** @deprecated use `t(locale).gift.status` */
export const GIFT_STATUS_LABEL = t('en').gift.status;

/** Personal event dashboard (PLAN.md §18). Never shows the user's own Secret Santa. */
export function renderPrivateDashboard(input: {
  event: EventRow;
  recipientName?: string;
  giftStatus?: GiftStatus;
  /** Status of the gift coming to this user (never who sends it). */
  incomingStatus?: GiftStatus;
  showAi?: boolean;
  showAnonymous?: boolean;
  locale?: Locale;
}): MessageView {
  const { event, recipientName, giftStatus, incomingStatus, showAi, showAnonymous } = input;
  const locale = input.locale ?? 'en';
  const m = t(locale);
  const p = m.private;
  const lines = [
    p.spaceTitle,
    '',
    m.event.eventLine(escapeHtml(event.name)),
    ...(recipientName !== undefined ? [p.recipient(escapeHtml(recipientName))] : []),
    m.event.budget(
      escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency)),
    ),
    m.event.exchangeDate(formatDateIn(locale, event.exchangeDate, event.timezone)),
    ...(giftStatus ? [p.yourGift(m.gift.status[giftStatus])] : []),
    ...(incomingStatus === 'RECEIVED' ? [p.incomingReceived] : []),
    ...(recipientName === undefined
      ? ['', event.status === 'CANCELLED' ? p.eventCancelled : p.notDrawn]
      : []),
  ];
  const buttons: ButtonView[][] = [];
  if (recipientName !== undefined) {
    buttons.push([{ text: p.reveal, callbackData: `rv:${event.id}` }]);
    buttons.push([{ text: p.recipientWishlist, callbackData: `rw:${event.id}` }]);
    if (showAi) buttons.push([{ text: p.aiAdvisor, callbackData: `ga:${event.id}:new` }]);
    if (showAnonymous) buttons.push([{ text: p.anonymous, callbackData: `an:${event.id}:menu` }]);
    if (event.status === 'DRAW_COMPLETED') {
      buttons.push(...giftStatusButtons(event.id, giftStatus, incomingStatus, locale));
    }
  }
  buttons.push([{ text: p.myWishlist, callbackData: `wl:${event.id}:view` }]);
  buttons.push([{ text: p.backToEvents, callbackData: 'evs' }]);
  return { text: lines.join('\n'), buttons };
}

/** Buttons to move my own gift forward (or back) and to confirm the one I received. */
export function giftStatusButtons(
  eventId: string,
  giving: GiftStatus | undefined,
  incoming: GiftStatus | undefined,
  locale: Locale = 'en',
): ButtonView[][] {
  const g = t(locale).gift;
  const gs = (status: string) => `gs:${eventId}:${status}`;
  const rows: ButtonView[][] = [];
  if (giving === 'NOT_PURCHASED') {
    rows.push([{ text: g.bought, callbackData: gs('purchased') }]);
  } else if (giving === 'PURCHASED') {
    rows.push([
      { text: g.delivered, callbackData: gs('delivered') },
      { text: g.notBought, callbackData: gs('notpurchased') },
    ]);
  } else if (giving === 'DELIVERED') {
    rows.push([{ text: g.notDelivered, callbackData: gs('purchased') }]);
  }
  if (incoming !== undefined && incoming !== 'RECEIVED') {
    rows.push([{ text: g.received, callbackData: gs('received') }]);
  }
  return rows;
}

function wishlistBody(view: WishlistView, locale: Locale): string[] {
  const m = t(locale);
  const { wishlist, items } = view;
  const lines: string[] = [];
  if (wishlist?.preferences) lines.push(m.private.preferences(escapeHtml(wishlist.preferences)));
  if (wishlist?.restrictions) lines.push(m.private.restrictions(escapeHtml(wishlist.restrictions)));
  if (wishlist && wishlist.interests.length > 0) {
    lines.push(m.private.interests(wishlist.interests.map(escapeHtml).join(', ')));
  }
  if (items.length > 0) {
    lines.push('', m.private.items);
    items.forEach((item, i) => {
      const price =
        item.estimatedPriceMinor != null ? ` (~${formatMinor(item.estimatedPriceMinor)})` : '';
      lines.push(`${i + 1}. ${escapeHtml(item.title)}${price}`);
      if (item.description) lines.push(`   ${escapeHtml(item.description)}`);
      if (item.productUrl) lines.push(`   ${escapeHtml(item.productUrl)}`);
    });
  }
  if (lines.length === 0) lines.push(m.common.nothingYet);
  return lines;
}

/** The reveal card (PLAN.md §16). */
export function renderRevealCard(input: {
  event: EventRow;
  recipientName: string;
  wishlist: WishlistView | null;
  showAi?: boolean;
  locale?: Locale;
}): MessageView {
  const { event, recipientName, wishlist, showAi } = input;
  const locale = input.locale ?? 'en';
  const m = t(locale);
  const p = m.private;
  const preview = wishlist?.items.slice(0, 5).map((i) => `- ${escapeHtml(i.title)}`) ?? [];
  const lines = [
    p.revealTitle,
    '',
    `🎁 <b>${escapeHtml(recipientName)}</b>`,
    '',
    m.event.budget(
      escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency)),
    ),
    m.event.exchange(formatDateIn(locale, event.exchangeDate, event.timezone)),
    '',
    p.wishlistLabel,
    ...(preview.length > 0 ? preview : [p.nothingYetParen]),
  ];
  return {
    text: lines.join('\n'),
    buttons: [
      ...(showAi ? [[{ text: p.aiIdeas, callbackData: `ga:${event.id}:new` }]] : []),
      [{ text: p.fullWishlist, callbackData: `rw:${event.id}` }],
      [{ text: p.backToSpace, callbackData: `my:${event.id}` }],
    ],
  };
}

export function renderRecipientWishlist(
  eventId: string,
  view: WishlistView,
  locale: Locale = 'en',
): MessageView {
  const m = t(locale);
  return {
    text: [
      m.private.recipientWishlistTitle(escapeHtml(view.ownerName)),
      '',
      ...wishlistBody(view, locale),
    ].join('\n'),
    buttons: [[{ text: m.common.back, callbackData: `my:${eventId}` }]],
  };
}

export function renderMyWishlist(
  eventId: string,
  view: WishlistView,
  showAi = false,
  locale: Locale = 'en',
): MessageView {
  const m = t(locale);
  const p = m.private;
  const wl = (text: string, action: string): ButtonView => ({
    text,
    callbackData: `wl:${eventId}:${action}`,
  });
  return {
    text: [p.myWishlistTitle, '', ...wishlistBody(view, locale)].join('\n'),
    buttons: [
      [wl(p.addItem, 'add'), wl(p.removeItem, 'rmmenu')],
      [wl(p.editPreferences, 'pref'), wl(p.editRestrictions, 'restr')],
      ...(showAi ? [[wl(p.buildWithAi, 'ai')]] : []),
      [wl(p.editInterests, 'int')],
      [{ text: m.common.back, callbackData: `my:${eventId}` }],
    ],
  };
}

export function renderRemoveItemMenu(
  eventId: string,
  view: WishlistView,
  locale: Locale = 'en',
): MessageView {
  const m = t(locale);
  const buttons: ButtonView[][] = view.items.map((item) => [
    { text: `🗑 ${item.title.slice(0, 40)}`, callbackData: `wi:${item.id}:rm` },
  ]);
  buttons.push([{ text: m.common.back, callbackData: `wl:${eventId}:view` }]);
  return { text: view.items.length > 0 ? m.private.whichItem : m.private.noItems, buttons };
}

/** "Back to Events" list; `kind` decides what tapping an event does. */
export function renderEventPicker(
  events: { eventId: string; name: string }[],
  kind: 'my' | 'rv' | 'wl',
  locale: Locale = 'en',
): MessageView {
  const m = t(locale);
  if (events.length === 0) return { text: m.private.noEvents, buttons: [] };
  return {
    text: m.private.yourEvents,
    buttons: events.map((e) => [
      {
        text: `🎄 ${e.name.slice(0, 40)}`,
        callbackData: kind === 'wl' ? `wl:${e.eventId}:view` : `${kind}:${e.eventId}`,
      },
    ]),
  };
}

/** Organizer's private confirmation before the draw (PLAN.md §14). */
export function renderDrawConfirm(
  event: EventRow,
  participantCount: number,
  locale: Locale = 'en',
  exclusions = 0,
): MessageView {
  const m = t(locale);
  return {
    text: [
      m.draw.confirmTitle,
      '',
      m.event.eventLine(escapeHtml(event.name)),
      m.event.participants(String(participantCount)),
      '',
      m.draw.everyone,
      ...(exclusions > 0 ? [m.draw.exclusionsApply(exclusions)] : []),
      m.draw.locked,
    ].join('\n'),
    buttons: [
      [
        { text: m.draw.confirm, callbackData: `dc:${event.id}:${participantCount}` },
        { text: m.common.cancel, callbackData: panelCallback(event, 'back') },
      ],
    ],
  };
}

/** Public announcement; carries no assignment information. */
export function renderDrawAnnouncement(event: EventRow, locale: Locale = 'en'): MessageView {
  const m = t(locale);
  return {
    text: m.draw.announcement,
    buttons: [
      [{ text: m.dashboard.reveal, callbackData: `rv:${event.id}` }],
      [{ text: m.draw.openSpace, callbackData: `pv:${event.id}` }],
    ],
  };
}

/** Language picker (private: the user's language; group: the group's). */
export function renderLanguagePicker(scope: 'user' | 'group'): MessageView {
  const m = t('en').language;
  return {
    text: scope === 'user' ? m.choose : m.groupChoose,
    buttons: [
      [
        { text: '🇬🇧 English', callbackData: scope === 'user' ? 'lang:en' : 'glang:en' },
        { text: '🇬🇪 ქართული', callbackData: scope === 'user' ? 'lang:ka' : 'glang:ka' },
      ],
    ],
  };
}
