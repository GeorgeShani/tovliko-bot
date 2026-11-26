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
import { registerLanguage } from '@/bot/handlers/language.js';
import { LOCALES, isLocale, resolveLocale, t } from '@/i18n/index.js';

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
    // Language (PLAN.md §40): personal replies follow the user, group posts the group.
    ctx.locale = resolveLocale(ctx.dbUser, services.defaultLocale);
    ctx.chatLocale = ctx.locale;
    if (ctx.chat && ctx.chat.type !== 'private') {
      const group = await services.groups.getByChatId(ctx.chat.id);
      ctx.chatLocale = isLocale(group?.locale) ? group.locale : services.defaultLocale;
      if (!ctx.dbUser) ctx.locale = ctx.chatLocale;
    }
    await next();
  });

  bot.use(
    conversations({
      storage: {
        type: 'key',
        version: 2, // bump when conversation code changes incompatibly (2: locale argument)
        adapter: createPostgresStorage(db, 'conv:'),
      },
    }),
  );
  // Registered before the conversations so it always works.
  bot.command('cancel', async (ctx) => {
    const stopped = ctx.chat ? cancelAiRun(ctx.chat.id) : false;
    await ctx.conversation.exitAll();
    if (!stopped) await ctx.reply(t(ctx.locale).common.cancelled);
  });
  bot.use(createConversation(createEventWizard(services), CREATE_EVENT_CONVERSATION));
  bot.use(createConversation(editEventWizard(services), EDIT_EVENT_CONVERSATION));
  bot.use(createConversation(wishlistAddWizard(services), WISHLIST_ADD_CONVERSATION));
  bot.use(createConversation(wishlistTextWizard(services), WISHLIST_TEXT_CONVERSATION));
  bot.use(createConversation(wishlistAiWizard(services), WISHLIST_AI_CONVERSATION));
  bot.use(createConversation(eventAiWizard(services), EVENT_AI_CONVERSATION));
  bot.use(createConversation(anonComposeWizard(services), ANON_COMPOSE_CONVERSATION));

  registerLanguage(bot, services, logger);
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

/** Context-specific command menus (PLAN.md §39), in every supported language. */
export async function registerCommands(api: Api): Promise<void> {
  const PRIVATE = [
    'start',
    'help',
    'events',
    'recipient',
    'wishlist',
    'ask',
    'giftideas',
    'anonymous',
    'settings',
    'language',
    'privacy',
    'reset_ai',
    'cancel',
  ] as const;
  const GROUP = [
    'create',
    'santa',
    'join',
    'leave',
    'participants',
    'draw',
    'ask',
    'language',
    'setup',
  ] as const;
  for (const locale of LOCALES) {
    const c = t(locale).commands;
    // English is also the default for every other client language.
    const language = locale === 'en' ? {} : { language_code: locale };
    await api.setMyCommands(
      PRIVATE.map((command) => ({ command, description: c[command] })),
      { scope: { type: 'all_private_chats' }, ...language },
    );
    await api.setMyCommands(
      GROUP.map((command) => ({ command, description: c[command] })),
      { scope: { type: 'all_group_chats' }, ...language },
    );
  }
}
