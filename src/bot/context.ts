import type { Context, SessionFlavor } from 'grammy';
import type { ConversationFlavor, Conversation } from '@grammyjs/conversations';
import type { UserRow } from '@/database/schema/index.js';
import type { SessionData } from '@/bot/session.js';

export type BotContext = ConversationFlavor<
  Context &
    SessionFlavor<SessionData> & {
      /** Authenticated user, resolved from the Telegram update by middleware. */
      dbUser?: UserRow;
    }
>;

/** Context type used inside conversation functions. */
export type ConvContext = Context;
export type BotConversation = Conversation<BotContext, ConvContext>;
