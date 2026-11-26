import type { EventRow, NotificationType } from '@/database/schema/index.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import { manageLink } from '@/modules/dashboards/dashboard-view.js';
import { escapeHtml } from '@/shared/html.js';
import { formatDate } from '@/shared/time.js';

export interface TemplateContext {
  /** Who receives it: a user's private chat or the event's group. */
  target: 'user' | 'group';
  now: Date;
  botUsername: string;
}

const DAY_MS = 86_400_000;

/**
 * Deterministic templates (PLAN.md §37): no AI, cheap, localizable later.
 * Notifications never contain assignment details; private ones only carry
 * buttons that open the user's own space.
 */
export function renderNotification(
  type: NotificationType,
  event: EventRow,
  ctx: TemplateContext = { target: 'user', now: new Date(), botUsername: '' },
): MessageView | null {
  const name = escapeHtml(event.name);
  const space = { text: '💬 Open my space', callbackData: `my:${event.id}` };

  switch (type) {
    case 'ASSIGNMENT_AVAILABLE':
      return {
        text: `🎉 The names for <b>${name}</b> have been distributed!\n\nReady to discover your secret recipient? 🤫`,
        buttons: [[{ text: '🎁 Reveal My Recipient', callbackData: `rv:${event.id}` }]],
      };

    case 'WISHLIST_UPDATED':
      return {
        text: `📝 Your recipient updated their wishlist for <b>${name}</b>.`,
        buttons: [[{ text: '📝 View Wishlist', callbackData: `rw:${event.id}` }]],
      };

    case 'ANONYMOUS_REPORT':
      return {
        text: `🚩 A message in <b>${name}</b> was reported by a participant. The sender stays anonymous; repeated reports pause their messaging automatically.`,
        buttons: [],
      };

    case 'REGISTRATION_CLOSING_SOON':
      return {
        text: `⏰ Registration for <b>${name}</b> closes in less than 24 hours (${formatDate(event.registrationDeadline, event.timezone)}).\n\nWant to take part? Tap Join!`,
        buttons: [[{ text: '🎁 Join', callbackData: `jn:${event.id}` }]],
      };

    case 'REGISTRATION_CLOSED':
      return ctx.target === 'group'
        ? {
            text: `🔒 Registration for <b>${name}</b> is closed. The organizer will give out the names soon. 🎲`,
            buttons: [],
          }
        : {
            text: `🔒 Registration for <b>${name}</b> has closed. Ready to give out the names?`,
            buttons: ctx.botUsername
              ? [[{ text: '⚙️ Event Settings', url: manageLink(ctx.botUsername, event.id) }]]
              : [],
          };

    case 'GIFT_EXCHANGE_APPROACHING': {
      const msLeft = event.exchangeDate.getTime() - ctx.now.getTime();
      const days = Math.ceil(msLeft / DAY_MS);
      const when =
        msLeft <= 15 * 3_600_000
          ? 'is <b>today</b>! 🎄'
          : days <= 1
            ? 'is <b>tomorrow</b>!'
            : `is in <b>${days} days</b> (${formatDate(event.exchangeDate, event.timezone)}).`;
      return {
        text: `🎁 The gift exchange for <b>${name}</b> ${when}\n\nGot your gift ready?`,
        buttons: [[space]],
      };
    }

    case 'GIFT_RECEIPT_CONFIRMATION':
      return {
        text: `🎁 Did you receive your gift in <b>${name}</b>? Let your Secret Santa know!`,
        buttons: [[{ text: '✅ Yes, I received it', callbackData: `gs:${event.id}:received` }]],
      };

    case 'EVENT_COMPLETED':
      return {
        text: `✅ <b>${name}</b> is complete. Thank you for playing — see you next year! ☃️`,
        buttons: [],
      };

    default:
      return null; // DRAW_COMPLETED, ANONYMOUS_MESSAGE_RECEIVED: delivered by other paths
  }
}
