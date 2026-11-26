import type { EventRow, GiftStatus } from '@/database/schema/index.js';
import type { ButtonView, MessageView } from '@/modules/dashboards/chat-gateway.js';
import { panelCallback } from '@/modules/events/event-panel-view.js';
import type { WishlistView } from '@/modules/wishlists/wishlists.service.js';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget, formatMinor } from '@/shared/money.js';
import { formatDate } from '@/shared/time.js';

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
  aiSettings: /^ai:(yes|no|on|off)$/,
} as const;

export const GIFT_STATUS_LABEL: Record<GiftStatus, string> = {
  NOT_PURCHASED: 'Not purchased',
  PURCHASED: 'Purchased',
  DELIVERED: 'Delivered',
  RECEIVED: 'Received',
};

const backToEvents: ButtonView = { text: '🔙 Back to Events', callbackData: 'evs' };

/** Personal event dashboard (PLAN.md §18). Never shows the user's own Secret Santa. */
export function renderPrivateDashboard(input: {
  event: EventRow;
  recipientName?: string;
  giftStatus?: GiftStatus;
  /** Status of the gift coming to this user (never who sends it). */
  incomingStatus?: GiftStatus;
  showAi?: boolean;
  showAnonymous?: boolean;
}): MessageView {
  const { event, recipientName, giftStatus, incomingStatus, showAi, showAnonymous } = input;
  const lines = [
    '☃️ <b>Your Secret Santa Space</b>',
    '',
    `Event: ${escapeHtml(event.name)}`,
    ...(recipientName !== undefined ? [`Recipient: ${escapeHtml(recipientName)}`] : []),
    `Budget: ${escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency))}`,
    `Exchange date: ${formatDate(event.exchangeDate, event.timezone)}`,
    ...(giftStatus ? [`Your gift: ${GIFT_STATUS_LABEL[giftStatus]}`] : []),
    ...(incomingStatus === 'RECEIVED' ? ['Your gift from your Santa: received ✅'] : []),
    ...(recipientName === undefined
      ? [
          '',
          event.status === 'CANCELLED'
            ? 'This event was cancelled.'
            : "The names haven't been drawn yet. 🤫",
        ]
      : []),
  ];
  const buttons: ButtonView[][] = [];
  if (recipientName !== undefined) {
    buttons.push([{ text: '🎁 Reveal My Recipient', callbackData: `rv:${event.id}` }]);
    buttons.push([{ text: '📝 Recipient Wishlist', callbackData: `rw:${event.id}` }]);
    if (showAi) buttons.push([{ text: '✨ AI Gift Advisor', callbackData: `ga:${event.id}:new` }]);
    if (showAnonymous) {
      buttons.push([{ text: '💬 Anonymous messages', callbackData: `an:${event.id}:menu` }]);
    }
    if (event.status === 'DRAW_COMPLETED') {
      buttons.push(...giftStatusButtons(event.id, giftStatus, incomingStatus));
    }
  }
  buttons.push([{ text: '🎁 My Wishlist', callbackData: `wl:${event.id}:view` }]);
  buttons.push([backToEvents]);
  return { text: lines.join('\n'), buttons };
}

/** Buttons to move my own gift forward (or back) and to confirm the one I received. */
export function giftStatusButtons(
  eventId: string,
  giving: GiftStatus | undefined,
  incoming: GiftStatus | undefined,
): ButtonView[][] {
  const gs = (status: string) => `gs:${eventId}:${status}`;
  const rows: ButtonView[][] = [];
  if (giving === 'NOT_PURCHASED') {
    rows.push([{ text: '🛍️ I bought the gift', callbackData: gs('purchased') }]);
  } else if (giving === 'PURCHASED') {
    rows.push([
      { text: '📦 Gift delivered', callbackData: gs('delivered') },
      { text: '↩️ Not bought yet', callbackData: gs('notpurchased') },
    ]);
  } else if (giving === 'DELIVERED') {
    rows.push([{ text: '↩️ Not delivered yet', callbackData: gs('purchased') }]);
  }
  if (incoming !== undefined && incoming !== 'RECEIVED') {
    rows.push([{ text: '✅ I received my gift', callbackData: gs('received') }]);
  }
  return rows;
}

function wishlistBody(view: WishlistView): string[] {
  const { wishlist, items } = view;
  const lines: string[] = [];
  if (wishlist?.preferences) lines.push(`Preferences: ${escapeHtml(wishlist.preferences)}`);
  if (wishlist?.restrictions) lines.push(`🚫 Restrictions: ${escapeHtml(wishlist.restrictions)}`);
  if (wishlist && wishlist.interests.length > 0) {
    lines.push(`Interests: ${wishlist.interests.map(escapeHtml).join(', ')}`);
  }
  if (items.length > 0) {
    lines.push('', '<b>Items</b>');
    items.forEach((item, i) => {
      const price =
        item.estimatedPriceMinor != null ? ` (~${formatMinor(item.estimatedPriceMinor)})` : '';
      lines.push(`${i + 1}. ${escapeHtml(item.title)}${price}`);
      if (item.description) lines.push(`   ${escapeHtml(item.description)}`);
      if (item.productUrl) lines.push(`   ${escapeHtml(item.productUrl)}`);
    });
  }
  if (lines.length === 0) lines.push('Nothing here yet.');
  return lines;
}

/** The reveal card (PLAN.md §16). */
export function renderRevealCard(input: {
  event: EventRow;
  recipientName: string;
  wishlist: WishlistView | null;
  showAi?: boolean;
}): MessageView {
  const { event, recipientName, wishlist, showAi } = input;
  const preview = wishlist?.items.slice(0, 5).map((i) => `- ${escapeHtml(i.title)}`) ?? [];
  const lines = [
    '🤫 <b>Your secret recipient is...</b>',
    '',
    `🎁 <b>${escapeHtml(recipientName)}</b>`,
    '',
    `Budget: ${escapeHtml(formatBudget(event.budgetMinMinor, event.budgetMaxMinor, event.currency))}`,
    `Gift exchange: ${formatDate(event.exchangeDate, event.timezone)}`,
    '',
    'Wishlist:',
    ...(preview.length > 0 ? preview : ['(nothing yet)']),
  ];
  return {
    text: lines.join('\n'),
    buttons: [
      ...(showAi ? [[{ text: '✨ Get AI Gift Ideas', callbackData: `ga:${event.id}:new` }]] : []),
      [{ text: '📝 View Full Wishlist', callbackData: `rw:${event.id}` }],
      [{ text: '💬 Back to my space', callbackData: `my:${event.id}` }],
    ],
  };
}

export function renderRecipientWishlist(eventId: string, view: WishlistView): MessageView {
  return {
    text: [`📝 <b>${escapeHtml(view.ownerName)}'s wishlist</b>`, '', ...wishlistBody(view)].join(
      '\n',
    ),
    buttons: [[{ text: '⬅️ Back', callbackData: `my:${eventId}` }]],
  };
}

export function renderMyWishlist(eventId: string, view: WishlistView, showAi = false): MessageView {
  const wl = (text: string, action: string): ButtonView => ({
    text,
    callbackData: `wl:${eventId}:${action}`,
  });
  return {
    text: ['🎁 <b>My wishlist</b>', '', ...wishlistBody(view)].join('\n'),
    buttons: [
      [wl('➕ Add item', 'add'), wl('🗑 Remove item', 'rmmenu')],
      [wl('✏️ Preferences', 'pref'), wl('🚫 Restrictions', 'restr')],
      ...(showAi ? [[wl('✨ Build with AI', 'ai')]] : []),
      [wl('🏷 Interests', 'int')],
      [{ text: '⬅️ Back', callbackData: `my:${eventId}` }],
    ],
  };
}

export function renderRemoveItemMenu(eventId: string, view: WishlistView): MessageView {
  const buttons: ButtonView[][] = view.items.map((item) => [
    { text: `🗑 ${item.title.slice(0, 40)}`, callbackData: `wi:${item.id}:rm` },
  ]);
  buttons.push([{ text: '⬅️ Back', callbackData: `wl:${eventId}:view` }]);
  return {
    text: view.items.length > 0 ? 'Which item should I remove?' : 'You have no items yet.',
    buttons,
  };
}

/** "Back to Events" list; `kind` decides what tapping an event does. */
export function renderEventPicker(
  events: { eventId: string; name: string }[],
  kind: 'my' | 'rv' | 'wl',
): MessageView {
  if (events.length === 0) {
    return {
      text: "☃️ You're not part of any running Secret Santa yet. Press Join on a group's dashboard!",
      buttons: [],
    };
  }
  return {
    text: '☃️ <b>Your events</b>\nPick one:',
    buttons: events.map((e) => [
      {
        text: `🎄 ${e.name.slice(0, 40)}`,
        callbackData: kind === 'wl' ? `wl:${e.eventId}:view` : `${kind}:${e.eventId}`,
      },
    ]),
  };
}

/** Organizer's private confirmation before the draw (PLAN.md §14). */
export function renderDrawConfirm(event: EventRow, participantCount: number): MessageView {
  return {
    text: [
      '🎲 <b>Ready to distribute the names?</b>',
      '',
      `Event: ${escapeHtml(event.name)}`,
      `Participants: ${participantCount}`,
      '',
      'Every participant will receive exactly one recipient.',
      'Registration will be locked after confirmation.',
    ].join('\n'),
    buttons: [
      [
        { text: '🎲 Confirm Draw', callbackData: `dc:${event.id}:${participantCount}` },
        { text: '❌ Cancel', callbackData: panelCallback(event, 'back') },
      ],
    ],
  };
}

/** Public announcement; carries no assignment information. */
export function renderDrawAnnouncement(event: EventRow): MessageView {
  return {
    text: [
      '🎉 <b>The names have been distributed!</b>',
      '',
      'Everyone has received a secret recipient.',
      '',
      'Ready to discover yours?',
    ].join('\n'),
    buttons: [
      [{ text: '🎁 Reveal My Recipient', callbackData: `rv:${event.id}` }],
      [{ text: '💬 Open My Private Space', callbackData: `pv:${event.id}` }],
    ],
  };
}
