import type { Bot } from 'grammy';
import { AiError, AI_FALLBACK_MESSAGE } from '@/ai/errors.js';
import type { AdvisorMode } from '@/ai/gift-advisor/gift-advisor.service.js';
import { renderRecommendations } from '@/ai/gift-advisor/views.js';
import type { PendingView } from '@/ai/pending-actions/pending-actions.service.js';
import type { AiScope } from '@/ai/tools/types.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import { TelegramStreamWriter } from '@/integrations/telegram/streaming.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import type { Actor } from '@/modules/events/events.service.js';
import { renderStatus } from '@/modules/monitoring/monitoring.service.js';
import { PRIVATE_PATTERNS } from '@/modules/topics/private-views.js';
import { AppError } from '@/shared/errors.js';
import { escapeHtml } from '@/shared/html.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';
import { guarded } from '@/bot/handlers/errors.js';

export const PRIVACY_TEXT = [
  '🔒 <b>AI features & your privacy</b>',
  '',
  'Tovliko can use an AI model (OpenAI) to answer questions, suggest gifts and help with wishlists. These features are optional.',
  '',
  '<b>What is sent to the AI provider:</b> your message, your event budget and dates, and — only if you have turned AI on — wishlist details (interests, preferences, items) needed for the task.',
  '<b>What is not sent:</b> names, usernames or Telegram ids of other people, who has whom, or any database records.',
  '',
  'If someone is your recipient, their wishlist is shared with AI only if <i>they</i> allowed AI too. Your recent AI chat is kept for a limited time; /reset_ai clears it.',
  '',
  'Without AI everything else keeps working. You can change your choice any time in /settings.',
].join('\n');

const activeRuns = new Map<number, AbortController>();

/** Abort an in-flight AI reply in this chat (used by /cancel). */
export function cancelAiRun(chatId: number): boolean {
  const run = activeRuns.get(chatId);
  if (!run) return false;
  run.abort();
  return true;
}

export function renderConsentCard(): MessageView {
  return {
    text: `${PRIVACY_TEXT}\n\nTurn on AI features?`,
    buttons: [
      [
        { text: '✅ I agree', callbackData: 'ai:yes' },
        { text: '❌ No thanks', callbackData: 'ai:no' },
      ],
    ],
  };
}

export function renderPendingCard(view: PendingView): MessageView {
  return {
    text: `☃️ <b>Here's what I understood:</b>\n\n${escapeHtml(view.preview)}`,
    buttons: [
      [
        { text: '✅ Confirm', callbackData: `pa:${view.id}:ok` },
        { text: '❌ Cancel', callbackData: `pa:${view.id}:no` },
      ],
    ],
  };
}

const MODE_BY_ACTION: Record<string, AdvisorMode> = {
  new: 'fresh',
  more: 'more',
  cheap: 'cheaper',
  creative: 'creative',
  web: 'products',
};

/** Everything AI in Telegram: consent, chat, confirmations, gift advisor (PLAN.md §20–29). */
export function registerAiHandlers(bot: Bot<BotContext>, services: Services, logger: Logger) {
  const priv = bot.chatType('private');
  const groups = bot.chatType(['group', 'supergroup']);

  const actorOf = (ctx: BotContext): Actor => {
    if (!ctx.dbUser) throw new AppError('FORBIDDEN', 'I could not identify you.');
    return { userId: ctx.dbUser.id, telegramId: ctx.dbUser.telegramId };
  };
  const localeOf = (ctx: BotContext): 'en' | 'ka' =>
    ctx.dbUser?.languageCode === 'ka' ? 'ka' : 'en';
  const reply = (ctx: BotContext, view: MessageView) =>
    ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) });

  /** Present any AI failure to the user kindly; unexpected ones are logged, not shown. */
  async function reportError(ctx: BotContext, err: unknown): Promise<void> {
    if (err instanceof AiError) {
      if (err.code === 'NO_CONSENT') await reply(ctx, renderConsentCard());
      else if (err.code !== 'CANCELLED') await ctx.reply(err.userMessage).catch(() => undefined);
      return;
    }
    if (err instanceof AppError) {
      await ctx.reply(`☃️ ${err.message}`).catch(() => undefined);
      return;
    }
    logger.error({ err }, 'AI handler failed');
    await ctx.reply(AI_FALLBACK_MESSAGE).catch(() => undefined);
  }

  async function sendPendingCards(ctx: BotContext, actor: Actor, ids: string[]): Promise<void> {
    for (const id of ids) {
      const view = await services.pending.describe({ actor, id });
      if (view) await reply(ctx, renderPendingCard(view));
    }
  }

  async function buildScope(ctx: BotContext): Promise<AiScope> {
    const user = ctx.dbUser;
    const chat = ctx.chat;
    if (!user || !chat) throw new AppError('FORBIDDEN', 'I could not identify you.');
    const base = {
      userId: user.id,
      telegramId: user.telegramId,
      chatId: chat.id,
      locale: localeOf(ctx),
      pendingActionIds: [] as string[],
    };
    if (chat.type === 'private') {
      const threadId = ctx.msg?.is_topic_message ? ctx.msg.message_thread_id : undefined;
      const eventId =
        threadId !== undefined
          ? await services.privateSpace.eventForThread(user.id, chat.id, threadId)
          : undefined;
      return { ...base, chatKind: 'private', threadId, eventId };
    }
    const group = await services.groups.getByChatId(chat.id);
    const event = group && (await services.events.getActiveEventForGroup(group.id));
    return {
      ...base,
      chatKind: 'group',
      eventId: event?.id,
      isGroupAdmin: await services.gateway.isChatAdmin(chat.id, user.telegramId).catch(() => false),
    };
  }

  /** One assistant turn: streamed in private chats, a single reply in groups. */
  async function runAssistant(ctx: BotContext, text: string): Promise<void> {
    if (!services.ai.isEnabled()) {
      await ctx.reply(AI_FALLBACK_MESSAGE);
      return;
    }
    const scope = await buildScope(ctx);
    const chatId = ctx.chat!.id;
    const actor = actorOf(ctx);
    const controller = new AbortController();
    activeRuns.set(chatId, controller);
    await ctx.replyWithChatAction('typing').catch(() => undefined);

    const threadOpt = scope.threadId !== undefined ? { threadId: scope.threadId } : undefined;
    const writer =
      scope.chatKind === 'private'
        ? new TelegramStreamWriter({
            send: (t) =>
              services.gateway.sendMessage(
                chatId,
                { text: t, buttons: [], plain: true },
                threadOpt,
              ),
            edit: async (id, t) => {
              await services.gateway.editMessage(chatId, id, { text: t, buttons: [], plain: true });
            },
          })
        : null;

    try {
      const turn = await services.assistant.chat({
        scope,
        text,
        abortSignal: controller.signal,
        ...(writer ? { onText: (d: string) => writer.append(d) } : {}),
      });
      if (writer) await writer.finish(turn.text);
      else await ctx.reply(turn.text, { reply_parameters: { message_id: ctx.msg!.message_id } });
      await sendPendingCards(ctx, actor, turn.pendingActionIds);
    } catch (err) {
      if (writer && writer.fullText && err instanceof AiError && err.code !== 'CANCELLED') {
        await writer.fail('… (I got interrupted — please try again.)');
      } else if (writer && err instanceof AiError && err.code === 'CANCELLED') {
        await writer.finish().catch(() => undefined);
        await ctx.reply('Cancelled.').catch(() => undefined);
      } else {
        await reportError(ctx, err);
      }
    } finally {
      activeRuns.delete(chatId);
    }
  }

  // ---- consent, settings, privacy ------------------------------------------------------

  bot.command('privacy', (ctx) => ctx.reply(PRIVACY_TEXT, { parse_mode: 'HTML' }));

  priv.command(
    'settings',
    guarded(logger, async (ctx) => {
      const user = ctx.dbUser!;
      const on = user.aiEnabled && Boolean(user.aiDataConsentAt);
      await reply(ctx, {
        text: `⚙️ <b>Settings</b>\n\n🤖 AI features: <b>${on ? 'on' : 'off'}</b>\n\nAI is optional. Secret Santa works fully without it.`,
        buttons: [
          [
            on
              ? { text: '🔕 Turn AI off', callbackData: 'ai:off' }
              : { text: '✨ Turn AI on', callbackData: 'ai:on' },
          ],
        ],
      });
    }),
  );

  priv.callbackQuery(
    PRIVATE_PATTERNS.aiSettings,
    guarded(logger, async (ctx) => {
      const choice = (ctx.match as unknown as string[])[1]!;
      const actor = actorOf(ctx);
      if (choice === 'on') {
        // Turning AI on requires seeing the notice first.
        await ctx.answerCallbackQuery();
        await reply(ctx, renderConsentCard());
        return;
      }
      await services.users.setAiConsent(actor.userId, choice === 'yes');
      await ctx.answerCallbackQuery({ text: choice === 'yes' ? 'AI is on ✨' : 'AI is off' });
      await ctx
        .editMessageText(
          choice === 'yes'
            ? '✅ AI features are on. Ask me anything, or tap ✨ in your event space.'
            : '👍 AI features are off. Everything else works as usual. You can change this in /settings.',
          { reply_markup: { inline_keyboard: [] } },
        )
        .catch(() => undefined);
    }),
  );

  priv.command(
    'reset_ai',
    guarded(logger, async (ctx) => {
      const user = ctx.dbUser!;
      const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : null;
      await services.conversations.reset({ userId: user.id, chatId: ctx.chat.id, threadId });
      await ctx.reply('☃️ Done — I have forgotten our AI conversation here.');
    }),
  );

  // Operators only: switch AI off/on at runtime without a redeploy.
  bot.command('ai_kill', async (ctx) => {
    const id = ctx.from?.id;
    if (!id || !services.ai.config.adminTelegramIds.includes(id)) return; // silent for everyone else
    const arg = ctx.match.trim().toLowerCase();
    if (arg !== 'on' && arg !== 'off') {
      await ctx.reply(
        `AI is ${services.ai.isEnabled() ? 'enabled' : 'disabled'}. Use /ai_kill on|off.`,
      );
      return;
    }
    services.ai.setKillSwitch(arg === 'on');
    logger.warn({ killSwitch: arg === 'on' }, 'AI kill switch changed');
    await ctx.reply(arg === 'on' ? '🛑 AI is now switched OFF.' : '✅ AI is switched back ON.');
  });

  // Operators only: health, job queue and AI spend at a glance (/ai_usage is an alias).
  priv.command(['status', 'ai_usage'], async (ctx) => {
    const id = ctx.from?.id;
    if (!id || !services.ai.config.adminTelegramIds.includes(id)) return;
    await ctx.reply(renderStatus(await services.monitoring.snapshot()), { parse_mode: 'HTML' });
  });

  // ---- chat ---------------------------------------------------------------------------

  const askText = (ctx: BotContext & { match: string }) => ctx.match.trim();

  priv.command('ask', async (ctx) => {
    const text = askText(ctx);
    if (!text)
      return void (await ctx.reply('☃️ Ask me anything, e.g. "When is our gift exchange?"'));
    await runAssistant(ctx, text);
  });

  groups.command('ask', async (ctx) => {
    const text = askText(ctx);
    if (!text)
      return void (await ctx.reply(
        '☃️ Ask me about our Secret Santa, e.g. /ask when is the exchange?',
      ));
    await runAssistant(ctx, text);
  });

  // Group mentions and replies to the bot (the only plain messages privacy mode delivers).
  groups.on('message:text', async (ctx, next) => {
    const me = ctx.me.username?.toLowerCase();
    const text = ctx.msg.text;
    const mentioned = me && text.toLowerCase().includes(`@${me}`);
    const repliedToBot = ctx.msg.reply_to_message?.from?.id === ctx.me.id;
    if (text.startsWith('/') || (!mentioned && !repliedToBot)) return next();
    const clean = me ? text.replace(new RegExp(`@${me}`, 'gi'), '').trim() : text.trim();
    if (clean) await runAssistant(ctx, clean);
  });

  // ---- confirmations ------------------------------------------------------------------

  bot.callbackQuery(
    PRIVATE_PATTERNS.pendingAction,
    guarded(logger, async (ctx) => {
      const [, id, choice] = ctx.match as unknown as string[];
      const actor = actorOf(ctx);
      const finish = async (text: string) => {
        await ctx
          .editMessageText(text, { reply_markup: { inline_keyboard: [] } })
          .catch(() => undefined);
      };
      if (choice === 'no') {
        await services.pending.cancel({ actor, id: id! });
        await ctx.answerCallbackQuery({ text: 'Cancelled' });
        await finish('❌ Cancelled. Nothing was changed.');
        return;
      }
      const { message } = await services.pending.confirm({ actor, id: id! });
      await ctx.answerCallbackQuery({ text: 'Done ✅' });
      await finish(`✅ ${message}`);
    }),
  );

  // ---- gift advisor -------------------------------------------------------------------

  priv.command(
    'giftideas',
    guarded(logger, async (ctx) => {
      const events = await services.privateSpace.listEvents(actorOf(ctx).userId);
      if (events.length === 0)
        return void (await ctx.reply("You're not part of a running event yet."));
      if (events.length === 1) return void (await advise(ctx, events[0]!.eventId, 'fresh'));
      await reply(ctx, {
        text: '☃️ <b>Gift ideas for which event?</b>',
        buttons: events.map((e) => [
          { text: `🎄 ${e.name.slice(0, 40)}`, callbackData: `ga:${e.eventId}:new` },
        ]),
      });
    }),
  );

  async function advise(ctx: BotContext, eventId: string, mode: AdvisorMode): Promise<void> {
    if (!services.ai.isEnabled()) return void (await ctx.reply(AI_FALLBACK_MESSAGE));
    const actor = actorOf(ctx);
    await ctx.replyWithChatAction('typing').catch(() => undefined);
    try {
      const result = await services.advisor.recommend({
        userId: actor.userId,
        eventId,
        mode,
        locale: localeOf(ctx),
        ...(mode === 'fresh' ? { reuseWithinMs: 6 * 3_600_000 } : {}),
      });
      await services.privateSpace.sendToSpace(
        eventId,
        actor.userId,
        renderRecommendations(eventId, result, { webAvailable: result.webAvailable }),
      );
    } catch (err) {
      await reportError(ctx, err);
    }
  }

  priv.callbackQuery(PRIVATE_PATTERNS.giftAdvisor, async (ctx) => {
    const [, eventId, action] = ctx.match as unknown as string[];
    await ctx.answerCallbackQuery({ text: 'Thinking… ✨' }).catch(() => undefined);
    await advise(ctx, eventId!, MODE_BY_ACTION[action!] ?? 'fresh');
  });

  // Anything else typed in a private chat is a question for the assistant.
  // Registered last on purpose: commands and conversations are handled before it.
  priv.on('message:text', async (ctx) => {
    if (ctx.msg.text.startsWith('/')) return;
    await runAssistant(ctx, ctx.msg.text);
  });
}
