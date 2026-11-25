import { bigint, jsonb, pgTable, text, timestamp, uuid, boolean } from 'drizzle-orm/pg-core';

/*
 * Milestone 1 schema: only the tables required by the foundation
 * (users, groups, persistent bot sessions). The remaining tables from
 * PLAN.md §38 are added in the milestone that first needs them.
 * Telegram identifiers are BIGINT; mode 'number' is safe (ids < 2^53).
 */

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  telegramId: bigint('telegram_id', { mode: 'number' }).notNull().unique(),
  username: text('username'),
  firstName: text('first_name').notNull(),
  lastName: text('last_name'),
  languageCode: text('language_code').notNull().default('en'),
  privateChatId: bigint('private_chat_id', { mode: 'number' }),
  privateChatReady: boolean('private_chat_ready').notNull().default(false),
  aiEnabled: boolean('ai_enabled').notNull().default(true),
  aiDataConsentAt: timestamp('ai_data_consent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const groups = pgTable('groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  telegramChatId: bigint('telegram_chat_id', { mode: 'number' }).notNull().unique(),
  title: text('title').notNull(),
  timezone: text('timezone').notNull().default('Asia/Tbilisi'),
  defaultCurrency: text('default_currency').notNull().default('GEL'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const botSessions = pgTable('bot_sessions', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
