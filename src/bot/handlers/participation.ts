import type { Bot } from 'grammy';
import type { UserRow } from '@/database/schema/index.js';
import { GatewayError } from '@/modules/dashboards/chat-gateway.js';
import { GROUP_CALLBACK_PATTERN } from '@/modules/dashboards/dashboard-view.js';
import type { Actor } from '@/modules/events/events.service.js';
import {
  participantsAlert,
  renderParticipantList,
} from '@/modules/participants/participant-views.js';
import { t } from '@/i18n/index.js';
import { AppError } from '@/shared/errors.js';
import { escapeHtml } from '@/shared/html.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';
import { guarded } from '@/bot/handlers/errors.js';

type GroupContext = BotContext & { chat: NonNullable<BotContext['chat']> };

/**
 * Group interactions: join / leave / participants / private space / reveal /
 * draw entry. Anything confidential is answered privately (callback alert or
 * the user's own chat), never in the group.
 */
export function registerParticipation(bot: Bot<BotContext>, services: Services, logger: Logger) {
  const groups = bot.chatType(['group', 'supergroup']);

  function actorOf(ctx: BotContext): { actor: Actor; user: UserRow } {
    const user = ctx.dbUser;
    if (!user) {
      throw new AppError('FORBIDDEN', 'Please act as yourself, not as an anonymous admin.');
    }
    return { actor: { userId: user.id, telegramId: user.telegramId }, user };
  }

  const refreshDashboard = (eventId: string) =>
    services.dashboards
      .refresh(eventId)
      .catch((err: unknown) => logger.error({ err, eventId }, 'Dashboard refresh failed'));

  /** Open the user's private space (topic or chat). False if they cannot be reached yet. */
  async function openPrivateSpace(user: UserRow, eventId: string): Promise<boolean> {
    if (!user.privateChatReady || user.privateChatId == null) return false;
    try {
      await services.privateSpace.open({ eventId, userId: user.id });
      await services.anonymous
        .deliverPending(user.id, eventId)
        .catch((err: unknown) => logger.warn({ err }, 'Pending anonymous delivery failed'));
      return true;
    } catch (err) {
      if (err instanceof GatewayError && err.kind === 'blocked') {
        await services.users.markPrivateChatBlocked(user.telegramId);
      } else {
        logger.warn({ err }, 'Could not open private space');
      }
      return false;
    }
  }

  /** The event must belong to the chat where the interaction happened. */
  async function eventInChat(eventId: string, chatId: number) {
    const [event, group] = await Promise.all([
      services.events.getEvent(eventId),
      services.groups.getByChatId(chatId),
    ]);
    if (!event || !group || event.groupId !== group.id) {
      throw new AppError('FORBIDDEN', 'This event belongs to another group.');
    }
    return event;
  }

  async function activeEventOf(chatId: number) {
    const group = await services.groups.getByChatId(chatId);
    const event = group && (await services.events.getActiveEventForGroup(group.id));
    if (!event) {
      throw new AppError('NOT_FOUND', 'No active event here. An admin can start one with /create.');
    }
    return event;
  }

  async function doJoin(ctx: BotContext, eventId: string, chatId: number) {
    const { actor, user } = actorOf(ctx);
    const result = await services.participants.join({ actor, eventId, chatId });
    if (result.joined) {
      await refreshDashboard(eventId);
      await openPrivateSpace(user, eventId);
    }
    return result;
  }

  async function doLeave(ctx: BotContext, eventId: string, chatId: number) {
    const { actor } = actorOf(ctx);
    const result = await services.participants.leave({ actor, eventId, chatId });
    if (result.left) await refreshDashboard(eventId);
    return result;
  }

  groups.callbackQuery(
    GROUP_CALLBACK_PATTERN,
    guarded(logger, async (ctx: GroupContext) => {
      const [, kind, eventId] = ctx.match as unknown as string[];
      const chatId = ctx.chat.id;
      // Callback answers are shown only to the clicker: use their language.
      const p = t(ctx.locale).participants;

      if (kind === 'jn') {
        const result = await doJoin(ctx, eventId!, chatId);
        await ctx.answerCallbackQuery({
          text: result.joined ? p.joinedAlert : p.alreadyIn,
          show_alert: true,
        });
      } else if (kind === 'lv') {
        const result = await doLeave(ctx, eventId!, chatId);
        await ctx.answerCallbackQuery({ text: result.left ? p.left : p.notParticipating });
      } else if (kind === 'ps') {
        await eventInChat(eventId!, chatId);
        const people = await services.participants.list(eventId!);
        await ctx.answerCallbackQuery({
          text: participantsAlert(people, ctx.locale),
          show_alert: true,
        });
      } else if (kind === 'dr') {
        // Organizer-only; the confirmation happens privately (PLAN.md §14).
        const { actor } = actorOf(ctx);
        const event = await eventInChat(eventId!, chatId);
        await services.events.assertOrganizer(event.id, actor);
        await ctx.answerCallbackQuery({
          url: `https://t.me/${services.botUsername()}?start=draw_${event.id}`,
        });
      } else if (kind === 'rv') {
        // Reveal: the answer is a private callback alert, never a group message.
        const { actor, user } = actorOf(ctx);
        const event = await eventInChat(eventId!, chatId);
        const mine = await services.assignments.getMyRecipient(event.id, actor.userId);
        const name = mine.recipientName.slice(0, 80);
        await ctx.answerCallbackQuery({ text: p.revealAlert(name), show_alert: true });
        await openPrivateSpace(user, event.id);
      } else {
        // 'pv': straight to the user's own chat if connected, otherwise a one-user deep link.
        const { actor, user } = actorOf(ctx);
        const event = await eventInChat(eventId!, chatId);
        if (!(await services.participants.getActive(event.id, actor.userId))) {
          throw new AppError('FORBIDDEN', 'Join the event first.');
        }
        if (await openPrivateSpace(user, event.id)) {
          await ctx.answerCallbackQuery({ text: p.sentToPrivate });
          return;
        }
        const token = await services.invitations.issueForParticipant({
          eventId: event.id,
          userId: actor.userId,
        });
        // t.me/<bot>?start=... links are allowed as callback-answer URLs.
        await ctx.answerCallbackQuery({
          url: `https://t.me/${services.botUsername()}?start=event_${token}`,
        });
      }
    }),
  );

  groups.command(
    'join',
    guarded(logger, async (ctx: GroupContext) => {
      const event = await activeEventOf(ctx.chat.id);
      const result = await doJoin(ctx, event.id, ctx.chat.id);
      const name = escapeHtml(ctx.from?.first_name ?? '🎁');
      const p = t(ctx.chatLocale).participants;
      await ctx.reply(result.joined ? p.joined(name) : p.alreadyJoined(name), {
        parse_mode: 'HTML',
      });
    }),
  );

  groups.command(
    'leave',
    guarded(logger, async (ctx: GroupContext) => {
      const event = await activeEventOf(ctx.chat.id);
      const result = await doLeave(ctx, event.id, ctx.chat.id);
      const p = t(ctx.chatLocale).participants;
      await ctx.reply(result.left ? p.leftReply : p.notParticipating);
    }),
  );

  groups.command(
    'participants',
    guarded(logger, async (ctx: GroupContext) => {
      const event = await activeEventOf(ctx.chat.id);
      const people = await services.participants.list(event.id);
      await ctx.reply(renderParticipantList(event.name, people, ctx.chatLocale), {
        parse_mode: 'HTML',
      });
    }),
  );

  groups.command(
    'draw',
    guarded(logger, async (ctx: GroupContext) => {
      const { actor } = actorOf(ctx);
      const event = await activeEventOf(ctx.chat.id);
      await services.events.assertOrganizer(event.id, actor);
      const d = t(ctx.chatLocale);
      await ctx.reply(d.draw.confirmInPrivate, {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: d.group.giveOutNames,
                url: `https://t.me/${services.botUsername()}?start=draw_${event.id}`,
              },
            ],
          ],
        },
      });
    }),
  );
}
