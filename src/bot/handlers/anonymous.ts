import type { Bot } from 'grammy';
import { AiError } from '@/ai/errors.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import type { Actor } from '@/modules/events/events.service.js';
import {
  MESSAGING_PATTERNS,
  directionFromStart,
  renderIncomingMessage,
  renderMessagingMenu,
  renderReportConfirm,
} from '@/modules/messaging/messaging-views.js';
import { AppError } from '@/shared/errors.js';
import { t, translateError, type Locale } from '@/i18n/index.js';
import { escapeHtml } from '@/shared/html.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';
import { ANON_COMPOSE_CONVERSATION } from '@/bot/conversations/anonymous-compose.js';
import { guarded } from '@/bot/handlers/errors.js';
import { renderConsentCard } from '@/bot/handlers/ai.js';

/** Anonymous messaging in private chats (PLAN.md §24). */
export function registerAnonymousMessaging(
  bot: Bot<BotContext>,
  services: Services,
  logger: Logger,
) {
  const priv = bot.chatType('private');

  const actorOf = (ctx: BotContext): Actor => {
    if (!ctx.dbUser) throw new AppError('FORBIDDEN', 'I could not identify you.');
    return { userId: ctx.dbUser.id, telegramId: ctx.dbUser.telegramId };
  };
  const localeOf = (ctx: BotContext): Locale => ctx.locale;
  const sender = (ctx: BotContext) => ({
    firstName: ctx.dbUser!.firstName,
    lastName: ctx.dbUser!.lastName,
    username: ctx.dbUser!.username,
  });
  const reply = (ctx: BotContext, view: MessageView) =>
    ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) });
  const edit = (ctx: BotContext, view: MessageView) =>
    ctx
      .editMessageText(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) })
      .catch(() => undefined);

  async function compose(
    ctx: BotContext,
    eventId: string,
    direction: ReturnType<typeof directionFromStart>,
  ) {
    const actor = actorOf(ctx);
    // Check eligibility before starting so the error is immediate and friendly.
    await services.anonymous.resolve({ actor, eventId, direction });
    await ctx.conversation.enter(
      ANON_COMPOSE_CONVERSATION,
      eventId,
      direction,
      actor,
      localeOf(ctx),
      sender(ctx),
    );
  }

  priv.command(
    'anonymous',
    guarded(logger, async (ctx) => {
      const events = await services.privateSpace.listEvents(actorOf(ctx).userId);
      const drawn = [];
      for (const e of events) if (e.status === 'DRAW_COMPLETED') drawn.push(e);
      if (drawn.length === 0) {
        await ctx.reply(t(ctx.locale).anon.afterDraw);
        return;
      }
      if (drawn.length === 1)
        return void (await reply(ctx, renderMessagingMenu(drawn[0]!.eventId, ctx.locale)));
      await reply(ctx, {
        text: t(ctx.locale).anon.whichEvent,
        buttons: drawn.map((e) => [
          { text: `🎄 ${e.name.slice(0, 40)}`, callbackData: `an:${e.eventId}:menu` },
        ]),
      });
    }),
  );

  priv.callbackQuery(
    MESSAGING_PATTERNS.start,
    guarded(logger, async (ctx) => {
      const [, eventId, kind] = ctx.match as unknown as string[];
      await ctx.answerCallbackQuery();
      if (kind === 'menu') {
        return void (await reply(ctx, renderMessagingMenu(eventId!, ctx.locale)));
      }
      await compose(ctx, eventId!, directionFromStart(kind as 'to' | 'from'));
    }),
  );

  priv.callbackQuery(
    MESSAGING_PATTERNS.message,
    guarded(logger, async (ctx) => {
      const [, messageId, action] = ctx.match as unknown as string[];
      const actor = actorOf(ctx);
      // Only the message's recipient can act on it; this throws for anyone else.
      const { message, eventId } = await services.anonymous.getForRecipient(actor, messageId!);

      switch (action) {
        case 'reply': {
          await ctx.answerCallbackQuery();
          await compose(
            ctx,
            eventId,
            message.direction === 'TO_RECIPIENT' ? 'TO_SANTA' : 'TO_RECIPIENT',
          );
          return;
        }
        case 'tr': {
          const a = t(ctx.locale).anon;
          await ctx.answerCallbackQuery({ text: a.translating });
          try {
            const text = await services.messagingAssistant.translate({
              actor,
              eventId,
              text: message.content,
              target: localeOf(ctx),
            });
            await ctx.reply(`${a.translation}\n\n${escapeHtml(text)}`, { parse_mode: 'HTML' });
          } catch (err) {
            if (err instanceof AiError && err.code === 'NO_CONSENT')
              await reply(ctx, renderConsentCard(ctx.locale));
            else if (err instanceof AiError) {
              await ctx.reply(translateError(err.userMessage, ctx.locale));
            } else throw err;
          }
          return;
        }
        case 'rp':
          await ctx.answerCallbackQuery();
          await edit(ctx, renderReportConfirm(messageId!, ctx.locale));
          return;
        case 'rpy': {
          const { alreadyReported } = await services.anonymous.report(actor, messageId!);
          const a = t(ctx.locale).anon;
          await ctx.answerCallbackQuery({ text: alreadyReported ? a.alreadyReported : a.reported });
          await edit(ctx, { text: a.reportedText, buttons: [] });
          return;
        }
        case 'bl':
        case 'ub': {
          await services.anonymous.block(actor, messageId!, action === 'bl');
          const a = t(ctx.locale).anon;
          await ctx.answerCallbackQuery({ text: action === 'bl' ? a.blocked : a.unblocked });
          await edit(
            ctx,
            renderIncomingMessage(message, { blocked: action === 'bl', locale: ctx.locale }),
          );
          return;
        }
        default: {
          // 'keep': back to the message
          await ctx.answerCallbackQuery();
          const blocked = await services.anonymous.isBlocked(actor, messageId!);
          await edit(ctx, renderIncomingMessage(message, { blocked, locale: ctx.locale }));
        }
      }
    }),
  );
}
