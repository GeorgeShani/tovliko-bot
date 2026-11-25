import { GrammyError, type Bot } from 'grammy';
import type { UserRow } from '@/database/schema/index.js';
import { GROUP_CALLBACK_PATTERN } from '@/modules/dashboards/dashboard-view.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import type { Actor } from '@/modules/events/events.service.js';
import {
  JOINED_ALERT,
  participantsAlert,
  renderParticipantList,
  renderPersonalView,
} from '@/modules/participants/participant-views.js';
import { AppError } from '@/shared/errors.js';
import { escapeHtml } from '@/shared/html.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';
import { guarded } from '@/bot/handlers/errors.js';

type GroupContext = BotContext & { chat: NonNullable<BotContext['chat']> };

/** Join / leave / participants / private space, from dashboard buttons and commands. */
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

  /** Confidential delivery: only ever to the user's own private chat. */
  async function sendPrivately(user: UserRow, view: MessageView): Promise<boolean> {
    if (!user.privateChatReady || user.privateChatId == null) return false;
    try {
      await services.gateway.sendMessage(user.privateChatId, view);
      return true;
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 403) {
        await services.users.markPrivateChatBlocked(user.telegramId);
      } else {
        logger.warn({ err }, 'Could not send private message');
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
      await sendPrivately(user, renderPersonalView(result.event));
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

      if (kind === 'jn') {
        const result = await doJoin(ctx, eventId!, chatId);
        await ctx.answerCallbackQuery({
          text: result.joined ? JOINED_ALERT : "You're already in 🎁",
          show_alert: true,
        });
      } else if (kind === 'lv') {
        const result = await doLeave(ctx, eventId!, chatId);
        await ctx.answerCallbackQuery({
          text: result.left ? 'You left the event.' : "You weren't participating.",
        });
      } else if (kind === 'ps') {
        await eventInChat(eventId!, chatId);
        const people = await services.participants.list(eventId!);
        await ctx.answerCallbackQuery({ text: participantsAlert(people), show_alert: true });
      } else {
        // 'pv': open the private space — straight to the DM if connected,
        // otherwise through a one-user deep link.
        const { actor, user } = actorOf(ctx);
        const event = await eventInChat(eventId!, chatId);
        if (!(await services.participants.getActive(event.id, actor.userId))) {
          throw new AppError('FORBIDDEN', 'Join the event first.');
        }
        if (await sendPrivately(user, renderPersonalView(event))) {
          await ctx.answerCallbackQuery({ text: 'Sent to your private chat ☃️' });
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
      const name = escapeHtml(ctx.from?.first_name ?? 'You');
      await ctx.reply(result.joined ? `🎁 ${name} joined!` : `${name}, you're already in 🎁`, {
        parse_mode: 'HTML',
      });
    }),
  );

  groups.command(
    'leave',
    guarded(logger, async (ctx: GroupContext) => {
      const event = await activeEventOf(ctx.chat.id);
      const result = await doLeave(ctx, event.id, ctx.chat.id);
      await ctx.reply(result.left ? '🚪 You left the event.' : "You weren't participating.");
    }),
  );

  groups.command(
    'participants',
    guarded(logger, async (ctx: GroupContext) => {
      const event = await activeEventOf(ctx.chat.id);
      const people = await services.participants.list(event.id);
      await ctx.reply(renderParticipantList(event.name, people), { parse_mode: 'HTML' });
    }),
  );
}
