import { conversations, createConversation } from '@grammyjs/conversations';
import { Bot, session, type Api } from 'grammy';
import type { Database } from '@/database/client.js';
import { createTelegramGateway } from '@/integrations/telegram/gateway.js';
import type { AiModelSet } from '@/ai/ai.service.js';
import type { AiConfig } from '@/ai/config.js';
import { createServices, type Services } from '@/services.js';
import type { Logger } from '@/shared/logger.js';
import type { BotContext } from '@/bot/context.js';
import { CREATE_EVENT_CONVERSATION, createEventWizard } from '@/bot/conversations/create-event.js';
import { EDIT_EVENT_CONVERSATION, editEventWizard } from '@/bot/conversations/edit-event.js';
import { registerGroupHandlers } from '@/bot/handlers/group.js';
import { registerMembership } from '@/bot/handlers/membership.js';
import { registerParticipation } from '@/bot/handlers/participation.js';
import { registerPrivateHandlers } from '@/bot/handlers/private.js';
import { registerPrivateSpace } from '@/bot/handlers/private-space.js';
import { cancelAiRun, registerAiHandlers } from '@/bot/handlers/ai.js';
import { registerAnonymousMessaging } from '@/bot/handlers/anonymous.js';
import {
  ANON_COMPOSE_CONVERSATION,
  anonComposeWizard,
} from '@/bot/conversations/anonymous-compose.js';
import {
  EVENT_AI_CONVERSATION,
  WISHLIST_AI_CONVERSATION,
  eventAiWizard,
  wishlistAiWizard,
} from '@/bot/conversations/ai-wizards.js';
import {
  WISHLIST_ADD_CONVERSATION,
  WISHLIST_TEXT_CONVERSATION,
  wishlistAddWizard,
  wishlistTextWizard,
} from '@/bot/conversations/wishlist.js';
import { createPostgresSessionStorage, createPostgresStorage } from '@/bot/session.js';

export function createBot(opts: {
  token: string;
  db: Database;
  env: Parameters<typeof createServices>[0]['env'];
  aiConfig: AiConfig;
  aiProvider: AiModelSet | null;
  logger: Logger;
}): { bot: Bot<BotContext>; services: Services } {
  const { token, db, env, logger, aiConfig, aiProvider } = opts;
  const bot = new Bot<BotContext>(token);

  const services = createServices({
    db,
    gateway: createTelegramGateway(bot.api),
    env,
    aiConfig,
    aiProvider,
    logger,
    botUsername: () => {
      const username = bot.botInfo.username;
      if (!username) throw new Error('The bot has no username');
      return username;
    },
  });

  // Liveness: remember when the last update arrived (see /healthz and /status).
  bot.use(async (_ctx, next) => {
    services.monitoring.markUpdate();
    await next();
  });

  bot.use(session({ initial: () => ({}), storage: createPostgresSessionStorage(db) }));

  // Authenticate: resolve the Telegram identity into a user row for every update.
  bot.use(async (ctx, next) => {
    const from = ctx.from;
    if (from && !from.is_bot) {
      ctx.dbUser = await services.users.upsertFromTelegram({
        telegramId: from.id,
        username: from.username,
        firstName: from.first_name,
        lastName: from.last_name,
        languageCode: from.language_code,
      });
      const chat = ctx.chat;
      if (
        chat?.type === 'private' &&
        !ctx.myChatMember &&
        !(ctx.dbUser.privateChatReady && ctx.dbUser.privateChatId === chat.id)
      ) {
        await services.users.setPrivateChat(ctx.dbUser.id, chat.id, true);
      }
    }
    await next();
  });

  bot.use(
    conversations({
      storage: {
        type: 'key',
        version: 1, // bump when conversation code changes incompatibly
        adapter: createPostgresStorage(db, 'conv:'),
      },
    }),
  );
  // Registered before the conversations so it always works.
  bot.command('cancel', async (ctx) => {
    const stopped = ctx.chat ? cancelAiRun(ctx.chat.id) : false;
    await ctx.conversation.exitAll();
    if (!stopped) await ctx.reply('☃️ Cancelled.');
  });
  bot.use(createConversation(createEventWizard(services), CREATE_EVENT_CONVERSATION));
  bot.use(createConversation(editEventWizard(services), EDIT_EVENT_CONVERSATION));
  bot.use(createConversation(wishlistAddWizard(services), WISHLIST_ADD_CONVERSATION));
  bot.use(createConversation(wishlistTextWizard(services), WISHLIST_TEXT_CONVERSATION));
  bot.use(createConversation(wishlistAiWizard(services), WISHLIST_AI_CONVERSATION));
  bot.use(createConversation(eventAiWizard(services), EVENT_AI_CONVERSATION));
  bot.use(createConversation(anonComposeWizard(services), ANON_COMPOSE_CONVERSATION));

  registerMembership(bot, services, logger);
  registerGroupHandlers(bot, services, logger);
  registerParticipation(bot, services, logger);
  registerPrivateHandlers(bot, services, logger);
  registerPrivateSpace(bot, services, logger);
  registerAnonymousMessaging(bot, services, logger);
  registerAiHandlers(bot, services, logger); // last: its catch-all text handler must not shadow others

  bot.catch((err) => {
    // Log the error only; update payloads may contain private user content.
    logger.error({ err: err.error, updateId: err.ctx.update.update_id }, 'Unhandled bot error');
  });

  return { bot, services };
}

/** Context-specific command menus (PLAN.md §39), for what exists so far. */
export async function registerCommands(api: Api): Promise<void> {
  await api.setMyCommands(
    [
      { command: 'start', description: 'Open Tovliko' },
      { command: 'help', description: 'Display help' },
      { command: 'events', description: 'List my events' },
      { command: 'recipient', description: 'Reveal my secret recipient' },
      { command: 'wishlist', description: 'Manage my wishlist' },
      { command: 'ask', description: 'Ask Tovliko anything' },
      { command: 'giftideas', description: 'AI gift ideas for my recipient' },
      { command: 'anonymous', description: 'Send anonymous messages' },
      { command: 'settings', description: 'AI and other settings' },
      { command: 'privacy', description: 'AI privacy information' },
      { command: 'reset_ai', description: 'Forget our AI conversation' },
      { command: 'cancel', description: 'Cancel the current step' },
    ],
    { scope: { type: 'all_private_chats' } },
  );
  await api.setMyCommands(
    [
      { command: 'create', description: 'Create a Secret Santa event' },
      { command: 'santa', description: 'Show the event dashboard' },
      { command: 'join', description: 'Join the Secret Santa' },
      { command: 'leave', description: 'Leave the Secret Santa' },
      { command: 'participants', description: 'See who is participating' },
      { command: 'draw', description: 'Give out the names (organizer)' },
      { command: 'ask', description: 'Ask Tovliko about the event' },
      { command: 'setup', description: 'Check Tovliko setup' },
    ],
    { scope: { type: 'all_group_chats' } },
  );
}
