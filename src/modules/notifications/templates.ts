import type { EventRow, NotificationType } from '@/database/schema/index.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import { escapeHtml } from '@/shared/html.js';

/**
 * Deterministic, localizable-later templates (no AI). Notifications never
 * contain assignment details: they only carry a button that reveals them
 * privately on demand.
 */
export function renderNotification(type: NotificationType, event: EventRow): MessageView | null {
  const name = escapeHtml(event.name);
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
    default:
      return null; // other types arrive with later milestones
  }
}
