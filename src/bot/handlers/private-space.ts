import type { Bot } from 'grammy';
import { isLocale, t } from '@/i18n/index.js';
import type { GiftStatus } from '@/database/schema/index.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import type { Actor } from '@/modules/events/events.service.js';
import {
  PRIVATE_PATTERNS,
  renderEventPicker,
  renderMyWishlist,
  renderRecipientWishlist,
  renderRemoveItemMenu,
  renderDrawAnnouncement,
  renderRevealCard,
} from '@/modules/topics/private-views.js';
import { AppError } from '@/shared/errors.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';
import {
  WISHLIST_ADD_CONVERSATION,
  WISHLIST_TEXT_CONVERSATION,
  type WishlistTextField,
} from '@/bot/conversations/wishlist.js';
import { guarded } from '@/bot/handlers/errors.js';
import { WISHLIST_AI_CONVERSATION } from '@/bot/conversations/ai-wizards.js';

const GIFT_STATUS_ACTIONS: Record<string, GiftStatus> = {
  purchased: 'PURCHASED',
  delivered: 'DELIVERED',
  notpurchased: 'NOT_PURCHASED',
  received: 'RECEIVED',
};

const WISHLIST_TEXT_ACTIONS: Record<string, WishlistTextField> = {
  pref: 'pref',
  restr: 'restr',
  int: 'int',
};

/**
 * Participant-facing private chat: events list, private dashboards, recipient
 * reveal, wishlists, and the organizer's draw confirmation.
 */
export function registerPrivateSpace(bot: Bot<BotContext>, services: Services, logger: Logger) {
  const priv = bot.chatType('private');

  function actorOf(ctx: BotContext): Actor {
    if (!ctx.dbUser) throw new AppError('FORBIDDEN', 'I could not identify you.');
    return { userId: ctx.dbUser.id, telegramId: ctx.dbUser.telegramId };
  }

  const reply = (ctx: BotContext, view: MessageView) =>
    ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) });

  async function editInPlace(ctx: BotContext, view: MessageView) {
    await ctx
      .editMessageText(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) })
      .catch((err: unknown) => {
        if (!String(err).includes('message is not modified')) throw err;
      });
  }

  /** Reveal card for the caller's own recipient, delivered into the event's topic. */
  async function sendReveal(ctx: BotContext, actor: Actor, eventId: string) {
    const mine = await services.assignments.getMyRecipient(eventId, actor.userId);
    const wishlist = await services.wishlists
      .getRecipientWishlist(eventId, actor.userId)
      .catch(() => null);
    await services.privateSpace.sendToSpace(
      eventId,
      actor.userId,
      renderRevealCard({
        event: mine.event,
        recipientName: mine.recipientName,
        wishlist,
        showAi: services.ai.isEnabled(),
        locale: ctx.locale,
      }),
    );
  }

  async function sendEventPicker(ctx: BotContext, kind: 'my' | 'rv' | 'wl') {
    const events = await services.privateSpace.listEvents(actorOf(ctx).userId);
    const view = renderEventPicker(events, kind, ctx.locale);
    // A single event needs no picker.
    if (events.length === 1 && kind !== 'my') {
      const only = events[0]!;
      if (kind === 'rv') await sendReveal(ctx, actorOf(ctx), only.eventId);
      else {
        const wl = await services.wishlists.getMine(only.eventId, actorOf(ctx).userId);
        await reply(ctx, renderMyWishlist(only.eventId, wl, services.ai.isEnabled(), ctx.locale));
      }
      return;
    }
    await reply(ctx, view);
  }

  priv.command(
    'events',
    guarded(logger, (ctx) => sendEventPicker(ctx, 'my')),
  );
  priv.command(
    'recipient',
    guarded(logger, (ctx) => sendEventPicker(ctx, 'rv')),
  );
  priv.command(
    'wishlist',
    guarded(logger, (ctx) => sendEventPicker(ctx, 'wl')),
  );

  // "Back to Events" always lands in the main chat, outside any topic.
  priv.callbackQuery(
    PRIVATE_PATTERNS.events,
    guarded(logger, async (ctx) => {
      const events = await services.privateSpace.listEvents(actorOf(ctx).userId);
      await ctx.answerCallbackQuery();
      await services.gateway.sendMessage(ctx.chat!.id, renderEventPicker(events, 'my', ctx.locale));
    }),
  );

  priv.callbackQuery(
    PRIVATE_PATTERNS.open,
    guarded(logger, async (ctx) => {
      const eventId = (ctx.match as unknown as string[])[1]!;
      await services.privateSpace.open({ eventId, userId: actorOf(ctx).userId });
      await services.anonymous
        .deliverPending(actorOf(ctx).userId, eventId)
        .catch((err: unknown) => logger.warn({ err }, 'Pending anonymous delivery failed'));
      await ctx.answerCallbackQuery({ text: t(ctx.locale).private.opened });
    }),
  );

  priv.callbackQuery(
    PRIVATE_PATTERNS.reveal,
    guarded(logger, async (ctx) => {
      const eventId = (ctx.match as unknown as string[])[1]!;
      await sendReveal(ctx, actorOf(ctx), eventId);
      await ctx.answerCallbackQuery({ text: '🤫' });
    }),
  );

  // Gift tracking: the giver moves their own gift along; the recipient confirms receipt.
  priv.callbackQuery(
    PRIVATE_PATTERNS.giftStatus,
    guarded(logger, async (ctx) => {
      const [, eventId, action] = ctx.match as unknown as string[];
      const actor = actorOf(ctx);
      const status = GIFT_STATUS_ACTIONS[action!]!;
      await services.giftStatus.set({ actor, eventId: eventId!, status });
      await ctx.answerCallbackQuery({ text: t(ctx.locale).gift.toast[status] });
      await editInPlace(ctx, await services.privateSpace.renderDashboard(eventId!, actor.userId));
    }),
  );

  priv.callbackQuery(
    PRIVATE_PATTERNS.recipientWishlist,
    guarded(logger, async (ctx) => {
      const eventId = (ctx.match as unknown as string[])[1]!;
      const actor = actorOf(ctx);
      const view = await services.wishlists.getRecipientWishlist(eventId, actor.userId);
      await services.privateSpace.sendToSpace(
        eventId,
        actor.userId,
        renderRecipientWishlist(eventId, view, ctx.locale),
      );
      await ctx.answerCallbackQuery();
    }),
  );

  priv.callbackQuery(
    PRIVATE_PATTERNS.wishlist,
    guarded(logger, async (ctx) => {
      const [, eventId, action] = ctx.match as unknown as string[];
      const actor = actorOf(ctx);
      await ctx.answerCallbackQuery();
      if (action === 'view') {
        const view = await services.wishlists.getMine(eventId!, actor.userId);
        await editInPlace(
          ctx,
          renderMyWishlist(eventId!, view, services.ai.isEnabled(), ctx.locale),
        );
      } else if (action === 'rmmenu') {
        const view = await services.wishlists.getMine(eventId!, actor.userId);
        await editInPlace(ctx, renderRemoveItemMenu(eventId!, view, ctx.locale));
      } else if (action === 'ai') {
        await ctx.conversation.enter(WISHLIST_AI_CONVERSATION, eventId, actor, ctx.locale);
      } else if (action === 'add') {
        await ctx.conversation.enter(WISHLIST_ADD_CONVERSATION, eventId, actor, ctx.locale);
      } else {
        await ctx.conversation.enter(
          WISHLIST_TEXT_CONVERSATION,
          eventId,
          WISHLIST_TEXT_ACTIONS[action!],
          actor,
          ctx.locale,
        );
      }
    }),
  );

  priv.callbackQuery(
    PRIVATE_PATTERNS.removeItem,
    guarded(logger, async (ctx) => {
      const itemId = (ctx.match as unknown as string[])[1]!;
      const actor = actorOf(ctx);
      const eventId = await services.wishlists.removeItem({ itemId, userId: actor.userId });
      await ctx.answerCallbackQuery({ text: t(ctx.locale).common.removed });
      const view = await services.wishlists.getMine(eventId, actor.userId);
      await editInPlace(ctx, renderRemoveItemMenu(eventId, view, ctx.locale));
    }),
  );

  // Organizer confirms the draw (PLAN.md §14). The service re-checks everything.
  priv.callbackQuery(
    PRIVATE_PATTERNS.confirmDraw,
    guarded(logger, async (ctx) => {
      const [, eventId, count] = ctx.match as unknown as string[];
      const { event, participants } = await services.draw.draw({
        actor: actorOf(ctx),
        eventId: eventId!,
        expectedParticipants: Number(count),
      });
      const m = t(ctx.locale);
      await ctx.answerCallbackQuery({ text: m.draw.toast });
      await editInPlace(ctx, { text: m.draw.done(participants), buttons: [] });

      // Side effects after the commit: failures here never touch the assignments.
      await services.dashboards
        .refresh(event.id)
        .catch((err: unknown) => logger.error({ err, eventId }, 'Dashboard refresh failed'));
      const group = await services.groups.getById(event.groupId);
      if (group) {
        await services.gateway
          .sendMessage(
            group.telegramChatId,
            renderDrawAnnouncement(event, isLocale(group.locale) ? group.locale : 'en'),
          )
          .catch((err: unknown) => logger.error({ err, eventId }, 'Draw announcement failed'));
      }
    }),
  );
}
