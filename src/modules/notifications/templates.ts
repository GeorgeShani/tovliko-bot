import type { EventRow, NotificationType } from '@/database/schema/index.js';
import { formatDateIn, t, type Locale } from '@/i18n/index.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import { manageLink } from '@/modules/dashboards/dashboard-view.js';
import { escapeHtml } from '@/shared/html.js';

export interface TemplateContext {
  /** Who receives it: a user's private chat or the event's group. */
  target: 'user' | 'group';
  now: Date;
  botUsername: string;
  /** The recipient's language (the user's, or the group's). */
  locale?: Locale;
}

const DAY_MS = 86_400_000;

/**
 * Deterministic, localized templates (PLAN.md §37, §40): no AI, cheap.
 * Notifications never contain assignment details; private ones only carry
 * buttons that open the user's own space.
 */
export function renderNotification(
  type: NotificationType,
  event: EventRow,
  ctx: TemplateContext = { target: 'user', now: new Date(), botUsername: '' },
): MessageView | null {
  const locale = ctx.locale ?? 'en';
  const n = t(locale).notifications;
  const name = escapeHtml(event.name);
  const date = (d: Date) => formatDateIn(locale, d, event.timezone);
  const space = { text: n.openSpace, callbackData: `my:${event.id}` };
  const settings = ctx.botUsername
    ? [[{ text: t(locale).dashboard.settings, url: manageLink(ctx.botUsername, event.id) }]]
    : [];

  switch (type) {
    case 'ASSIGNMENT_AVAILABLE':
      return {
        text: n.assignment(name),
        buttons: [[{ text: t(locale).dashboard.reveal, callbackData: `rv:${event.id}` }]],
      };

    case 'WISHLIST_UPDATED':
      return {
        text: n.wishlistUpdated(name),
        buttons: [[{ text: n.viewWishlist, callbackData: `rw:${event.id}` }]],
      };

    case 'ANONYMOUS_REPORT':
      return { text: n.report(name), buttons: [] };

    case 'REGISTRATION_CLOSING_SOON':
      return {
        text: n.closingSoon(name, date(event.registrationDeadline)),
        buttons: [[{ text: t(locale).dashboard.join, callbackData: `jn:${event.id}` }]],
      };

    case 'REGISTRATION_CLOSED':
      return ctx.target === 'group'
        ? { text: n.closedGroup(name), buttons: [] }
        : { text: n.closedOrganizer(name), buttons: settings };

    case 'GIFT_EXCHANGE_APPROACHING': {
      const msLeft = event.exchangeDate.getTime() - ctx.now.getTime();
      const days = Math.ceil(msLeft / DAY_MS);
      const when =
        msLeft <= 15 * 3_600_000
          ? n.today
          : days <= 1
            ? n.tomorrow
            : n.inDays(days, date(event.exchangeDate));
      return { text: n.approaching(name, when), buttons: [[space]] };
    }

    case 'GIFT_RECEIPT_CONFIRMATION':
      return {
        text: n.receipt(name),
        buttons: [[{ text: n.receiptYes, callbackData: `gs:${event.id}:received` }]],
      };

    case 'EVENT_COMPLETED':
      return { text: n.completed(name), buttons: [] };

    case 'NEXT_EDITION_READY':
      return { text: n.nextEdition(name, date(event.exchangeDate)), buttons: settings };

    default:
      return null; // DRAW_COMPLETED, ANONYMOUS_MESSAGE_RECEIVED: delivered by other paths
  }
}
