import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { EVENT_STATUSES } from '@/modules/events/event-lifecycle.js';

/*
 * Schema grows per milestone: M1 foundation (users, groups, sessions),
 * M2 events. The remaining tables from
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

export const eventStatus = pgEnum('event_status', EVENT_STATUSES);

export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => groups.id),
    organizerId: uuid('organizer_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    description: text('description'),
    status: eventStatus('status').notNull().default('DRAFT'),
    currency: text('currency').notNull(),
    budgetMinMinor: integer('budget_min_minor').notNull(),
    budgetMaxMinor: integer('budget_max_minor').notNull(),
    registrationDeadline: timestamp('registration_deadline', { withTimezone: true }).notNull(),
    exchangeDate: timestamp('exchange_date', { withTimezone: true }).notNull(),
    timezone: text('timezone').notNull(),
    minParticipants: integer('min_participants').notNull().default(3),
    maxParticipants: integer('max_participants'),
    anonymousMessagingEnabled: boolean('anonymous_messaging_enabled').notNull().default(true),
    aiEnabled: boolean('ai_enabled').notNull().default(true),
    aiWebSearchEnabled: boolean('ai_web_search_enabled').notNull().default(false),
    /** Optimistic-concurrency token; bumped on every change. */
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    check('events_budget_non_negative', sql`${t.budgetMinMinor} >= 0`),
    check('events_budget_range', sql`${t.budgetMinMinor} <= ${t.budgetMaxMinor}`),
    check('events_deadline_before_exchange', sql`${t.registrationDeadline} < ${t.exchangeDate}`),
    check(
      'events_participant_limits',
      sql`${t.maxParticipants} is null or ${t.maxParticipants} >= ${t.minParticipants}`,
    ),
    // At most one non-final event per group.
    uniqueIndex('events_one_active_per_group')
      .on(t.groupId)
      .where(sql`${t.status} not in ('COMPLETED', 'CANCELLED', 'ARCHIVED')`),
  ],
);

export const eventOrganizers = pgTable(
  'event_organizers',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.userId] })],
);

export const groupDashboards = pgTable('group_dashboards', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id')
    .notNull()
    .unique()
    .references(() => events.id, { onDelete: 'cascade' }),
  telegramChatId: bigint('telegram_chat_id', { mode: 'number' }).notNull(),
  telegramMessageId: bigint('telegram_message_id', { mode: 'number' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type EventRow = typeof events.$inferSelect;
export type GroupRow = typeof groups.$inferSelect;
export type UserRow = typeof users.$inferSelect;

export const PARTICIPANT_STATUSES = ['ACTIVE', 'LEFT', 'REMOVED'] as const;
export type ParticipantStatus = (typeof PARTICIPANT_STATUSES)[number];
export const participantStatus = pgEnum('participant_status', PARTICIPANT_STATUSES);

export const participants = pgTable(
  'participants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    status: participantStatus('status').notNull().default('ACTIVE'),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('participants_event_user_unique').on(t.eventId, t.userId)],
);

/**
 * Onboarding deep-link tokens. Only a SHA-256 hash is stored. A token is bound
 * to one user (`userId`) and never grants access by itself: redemption also
 * requires that user to be an active participant.
 */
export const invitations = pgTable(
  'invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    maxUses: integer('max_uses'),
    uses: integer('uses').notNull().default(0),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('invitations_uses_non_negative', sql`${t.uses} >= 0`)],
);

export type ParticipantRow = typeof participants.$inferSelect;
