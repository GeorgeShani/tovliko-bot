import type { Executors } from '@/ai/pending-actions/pending-actions.service.js';
import type { GiftStatusService } from '@/modules/assignments/gift-status.service.js';
import { label } from '@/modules/assignments/gift-status.service.js';
import type { ChatGateway } from '@/modules/dashboards/chat-gateway.js';
import type { DashboardsService } from '@/modules/dashboards/dashboards.service.js';
import type { EventsService } from '@/modules/events/events.service.js';
import type { GroupsService } from '@/modules/groups/groups.service.js';
import type { WishlistsService } from '@/modules/wishlists/wishlists.service.js';
import { AppError } from '@/shared/errors.js';
import { escapeHtml } from '@/shared/html.js';
import type { Logger } from '@/shared/logger.js';

export interface ExecutorDeps {
  events: EventsService;
  wishlists: WishlistsService;
  giftStatus: GiftStatusService;
  dashboards: DashboardsService;
  groups: GroupsService;
  gateway: ChatGateway;
  logger: Logger;
}

/** Join two bits of free text with "; " while respecting the 500 char field limit. */
function mergeText(
  existing: string | null | undefined,
  addition: string | null | undefined,
): string | null {
  const add = addition?.trim();
  if (!add) return null;
  const base = existing?.trim();
  if (!base) return add;
  if (base.toLowerCase().includes(add.toLowerCase())) return null; // nothing new
  return `${base}; ${add}`;
}

/**
 * The only code that applies AI proposals. Everything goes through the normal
 * application services, which enforce authorization and state on their own,
 * so a confirmation can never do more than the user could do directly.
 */
export function createExecutors(deps: ExecutorDeps): Executors {
  const refresh = (eventId: string) =>
    deps.dashboards
      .refresh(eventId)
      .catch((err: unknown) => deps.logger.error({ err, eventId }, 'Dashboard refresh failed'));

  return {
    async WISHLIST_UPDATE({ actor, payload }) {
      const current = await deps.wishlists.getMine(payload.eventId, actor.userId);
      const preferences = mergeText(current.wishlist?.preferences, payload.appendPreferences);
      const restrictions = mergeText(current.wishlist?.restrictions, payload.appendRestrictions);
      const known = new Set((current.wishlist?.interests ?? []).map((i) => i.toLowerCase()));
      const newInterests = payload.addInterests.filter((i) => !known.has(i.toLowerCase()));
      const interests = [...(current.wishlist?.interests ?? []), ...newInterests];

      if (preferences !== null || restrictions !== null || newInterests.length > 0) {
        await deps.wishlists.updateTexts({
          eventId: payload.eventId,
          userId: actor.userId,
          patch: {
            ...(preferences !== null ? { preferences } : {}),
            ...(restrictions !== null ? { restrictions } : {}),
            ...(newInterests.length > 0 ? { interests } : {}),
          },
        });
      }
      const titles = new Set(current.items.map((i) => i.title.toLowerCase()));
      let added = 0;
      for (const item of payload.addItems) {
        if (titles.has(item.title.toLowerCase())) continue;
        titles.add(item.title.toLowerCase());
        await deps.wishlists.addItem({ eventId: payload.eventId, userId: actor.userId, item });
        added++;
      }
      return `Saved to your wishlist ✅${added > 0 ? ` (${added} new item${added === 1 ? '' : 's'})` : ''}`;
    },

    async GIFT_STATUS_UPDATE({ actor, payload }) {
      const status = await deps.giftStatus.set({
        actor,
        eventId: payload.eventId,
        status: payload.status,
      });
      return `Gift marked as ${label(status)} ✅`;
    },

    async EVENT_CREATE({ actor, payload }) {
      const { config } = payload;
      const event = await deps.events.createEvent({
        actor,
        groupChatId: payload.groupChatId,
        config: {
          ...config,
          registrationDeadline: new Date(config.registrationDeadline),
          exchangeDate: new Date(config.exchangeDate),
        },
      });
      await refresh(event.id);
      return 'Event created ✅ The dashboard is in the group; use ⚙️ Event Settings to open registration.';
    },

    async EVENT_SETTINGS_UPDATE({ actor, payload, expectedEventVersion }) {
      if (expectedEventVersion == null)
        throw new AppError('STALE', 'This proposal is out of date.');
      const { patch } = payload;
      const event = await deps.events.updateSettings({
        actor,
        eventId: payload.eventId,
        expectedVersion: expectedEventVersion,
        patch: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.currency !== undefined ? { currency: patch.currency } : {}),
          ...(patch.budgetMinMinor !== undefined ? { budgetMinMinor: patch.budgetMinMinor } : {}),
          ...(patch.budgetMaxMinor !== undefined ? { budgetMaxMinor: patch.budgetMaxMinor } : {}),
          ...(patch.registrationDeadline !== undefined
            ? { registrationDeadline: new Date(patch.registrationDeadline) }
            : {}),
          ...(patch.exchangeDate !== undefined
            ? { exchangeDate: new Date(patch.exchangeDate) }
            : {}),
          ...(patch.maxParticipants !== undefined
            ? { maxParticipants: patch.maxParticipants }
            : {}),
        },
      });
      await refresh(event.id);
      return 'Event settings updated ✅';
    },

    async REGISTRATION_CLOSE({ actor, payload, expectedEventVersion }) {
      if (expectedEventVersion == null)
        throw new AppError('STALE', 'This proposal is out of date.');
      const event = await deps.events.transition({
        actor,
        eventId: payload.eventId,
        to: 'REGISTRATION_CLOSED',
        expectedVersion: expectedEventVersion,
      });
      await refresh(event.id);
      return 'Registration closed 🔒';
    },

    async ANNOUNCEMENT({ actor, payload }) {
      const event = await deps.events.assertOrganizer(payload.eventId, actor);
      if (
        event.status === 'CANCELLED' ||
        event.status === 'COMPLETED' ||
        event.status === 'ARCHIVED'
      ) {
        throw new AppError('INVALID_STATE', 'This event has ended.');
      }
      const group = await deps.groups.getById(event.groupId);
      if (!group?.isActive) throw new AppError('NOT_FOUND', 'I am no longer in that group.');
      await deps.gateway.sendMessage(group.telegramChatId, {
        text: `📣 <b>${escapeHtml(event.name)}</b>\n\n${escapeHtml(payload.text)}`,
        buttons: [],
      });
      return 'Announcement sent to the group ✅';
    },
  };
}
