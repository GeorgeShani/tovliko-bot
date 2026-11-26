import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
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
  /** Explicit language choice (/language); overrides the Telegram client language. */
  locale: text('locale'),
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
  /** Language for group posts (dashboard, announcements). */
  locale: text('locale').notNull().default('en'),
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
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** Repeat every year: next year's draft is prepared automatically. */
    recurring: boolean('recurring').notNull().default(false),
    /** Last year's edition of this exchange (recurring events). */
    previousEventId: uuid('previous_event_id'),
    /** Nobody gets the same person they had in the previous edition. */
    excludePreviousRecipients: boolean('exclude_previous_recipients').notNull().default(true),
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
    foreignKey({
      name: 'events_previous_event_fk',
      columns: [t.previousEventId],
      foreignColumns: [t.id],
    }).onDelete('set null'),
    // An edition has at most one successor.
    uniqueIndex('events_previous_event_unique').on(t.previousEventId),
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
  (t) => [
    uniqueIndex('participants_event_user_unique').on(t.eventId, t.userId),
    // Lets assignments reference (event, participant) so both sides provably share an event.
    unique('participants_event_id_id').on(t.eventId, t.id),
  ],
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

export const GIFT_STATUSES = ['NOT_PURCHASED', 'PURCHASED', 'DELIVERED', 'RECEIVED'] as const;
export type GiftStatus = (typeof GIFT_STATUSES)[number];
export const giftStatus = pgEnum('gift_status', GIFT_STATUSES);

/**
 * Who gives to whom. No application API returns the full mapping: reads are
 * always scoped to the requesting participant's own row.
 */
export const assignments = pgTable(
  'assignments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    giverId: uuid('giver_id').notNull(),
    recipientId: uuid('recipient_id').notNull(),
    giftStatus: giftStatus('gift_status').notNull().default('NOT_PURCHASED'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('assignments_event_giver_unique').on(t.eventId, t.giverId),
    unique('assignments_event_recipient_unique').on(t.eventId, t.recipientId),
    check('assignments_no_self', sql`${t.giverId} <> ${t.recipientId}`),
    foreignKey({
      name: 'assignments_giver_fk',
      columns: [t.eventId, t.giverId],
      foreignColumns: [participants.eventId, participants.id],
    }),
    foreignKey({
      name: 'assignments_recipient_fk',
      columns: [t.eventId, t.recipientId],
      foreignColumns: [participants.eventId, participants.id],
    }),
  ],
);

export const NOTIFICATION_TYPES = [
  'REGISTRATION_CLOSING_SOON',
  'REGISTRATION_CLOSED',
  'DRAW_COMPLETED',
  'ASSIGNMENT_AVAILABLE',
  'WISHLIST_UPDATED',
  'ANONYMOUS_MESSAGE_RECEIVED',
  'GIFT_EXCHANGE_APPROACHING',
  'GIFT_RECEIPT_CONFIRMATION',
  'EVENT_COMPLETED',
  'ANONYMOUS_REPORT',
  'NEXT_EDITION_READY',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
export const notificationType = pgEnum('notification_type', NOTIFICATION_TYPES);

export const NOTIFICATION_STATUSES = [
  'PENDING',
  'PROCESSING',
  'SENT',
  'FAILED',
  'SKIPPED',
] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];
export const notificationStatus = pgEnum('notification_status', NOTIFICATION_STATUSES);

/** Transactional outbox: rows are written in the same transaction as the change they announce. */
export const notificationJobs = pgTable(
  'notification_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    /** Recipient user (private chat). Null for group-targeted jobs. */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** Group chat to post into, for group-targeted jobs. */
    telegramChatId: bigint('telegram_chat_id', { mode: 'number' }),
    type: notificationType('type').notNull(),
    status: notificationStatus('status').notNull().default('PENDING'),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull().defaultNow(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    /** When a worker claimed the job; stale claims are recovered after a crash. */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('notification_jobs_due_idx').on(t.status, t.nextAttemptAt),
    check(
      'notification_jobs_has_target',
      sql`${t.userId} is not null or ${t.telegramChatId} is not null`,
    ),
  ],
);

export const TOPIC_STATUSES = ['ACTIVE', 'UNAVAILABLE', 'DELETED'] as const;
export type TopicStatus = (typeof TOPIC_STATUSES)[number];
export const topicStatus = pgEnum('topic_status', TOPIC_STATUSES);

/** One private topic per (event, user) inside the user's direct chat with the bot. */
export const privateTopics = pgTable(
  'private_topics',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    telegramChatId: bigint('telegram_chat_id', { mode: 'number' }).notNull(),
    messageThreadId: bigint('message_thread_id', { mode: 'number' }),
    status: topicStatus('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('private_topics_event_user_unique').on(t.eventId, t.userId)],
);

export const wishlists = pgTable('wishlists', {
  id: uuid('id').primaryKey().defaultRandom(),
  participantId: uuid('participant_id')
    .notNull()
    .unique()
    .references(() => participants.id, { onDelete: 'cascade' }),
  preferences: text('preferences'),
  restrictions: text('restrictions'),
  interests: jsonb('interests')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const wishlistItems = pgTable('wishlist_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  wishlistId: uuid('wishlist_id')
    .notNull()
    .references(() => wishlists.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description'),
  productUrl: text('product_url'),
  estimatedPriceMinor: integer('estimated_price_minor'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type AssignmentRow = typeof assignments.$inferSelect;
export type NotificationJobRow = typeof notificationJobs.$inferSelect;
export type WishlistRow = typeof wishlists.$inferSelect;
export type WishlistItemRow = typeof wishlistItems.$inferSelect;

export const AI_ASSISTANT_TYPES = [
  'GENERAL',
  'GIFT_ADVISOR',
  'WISHLIST',
  'ORGANIZER',
  'MESSAGING',
] as const;
export type AiAssistantType = (typeof AI_ASSISTANT_TYPES)[number];
export const aiAssistantType = pgEnum('ai_assistant_type', AI_ASSISTANT_TYPES);

export const aiConversationStatus = pgEnum('ai_conversation_status', ['ACTIVE', 'RESET']);
export const aiMessageRole = pgEnum('ai_message_role', ['user', 'assistant']);

/** One conversation per (user, chat, topic, assistant). Never shared across users or events. */
export const aiConversations = pgTable(
  'ai_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'cascade' }),
    telegramChatId: bigint('telegram_chat_id', { mode: 'number' }).notNull(),
    messageThreadId: bigint('message_thread_id', { mode: 'number' }),
    assistantType: aiAssistantType('assistant_type').notNull(),
    status: aiConversationStatus('status').notNull().default('ACTIVE'),
    /** Model-written digest of older turns; treated as untrusted data when replayed. */
    summary: text('summary'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (t) => [index('ai_conversations_user_idx').on(t.userId, t.status)],
);

/** Only plain user/assistant text is kept: no tool calls or tool results (which may hold private data). */
export const aiMessages = pgTable(
  'ai_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => aiConversations.id, { onDelete: 'cascade' }),
    role: aiMessageRole('role').notNull(),
    content: jsonb('content').$type<{ text: string }>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_messages_conversation_idx').on(t.conversationId, t.createdAt)],
);

export const aiUsageStatus = pgEnum('ai_usage_status', [
  'SUCCESS',
  'ERROR',
  'TIMEOUT',
  'INVALID_OUTPUT',
  'ABORTED',
]);

export const aiUsage = pgTable(
  'ai_usage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id').references(() => aiConversations.id, {
      onDelete: 'set null',
    }),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    assistantType: aiAssistantType('assistant_type').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cachedTokens: integer('cached_tokens'),
    /** Estimated from a configurable price table; provider billing is authoritative. */
    estimatedCostMicroUsd: bigint('estimated_cost_micro_usd', { mode: 'number' })
      .notNull()
      .default(0),
    webSearches: integer('web_searches').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    status: aiUsageStatus('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'ai_usage_non_negative',
      sql`${t.inputTokens} >= 0 and ${t.outputTokens} >= 0 and ${t.estimatedCostMicroUsd} >= 0 and ${t.durationMs} >= 0`,
    ),
    index('ai_usage_user_day_idx').on(t.userId, t.createdAt),
    index('ai_usage_event_day_idx').on(t.eventId, t.createdAt),
    index('ai_usage_created_idx').on(t.createdAt),
  ],
);

export const AI_ACTION_TYPES = [
  'WISHLIST_UPDATE',
  'GIFT_STATUS_UPDATE',
  'EVENT_CREATE',
  'EVENT_SETTINGS_UPDATE',
  'REGISTRATION_CLOSE',
  'ANNOUNCEMENT',
] as const;
export type AiActionType = (typeof AI_ACTION_TYPES)[number];
export const aiActionType = pgEnum('ai_action_type', AI_ACTION_TYPES);
export const aiActionStatus = pgEnum('ai_action_status', [
  'PENDING',
  'EXECUTING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
]);

/** A sensitive change proposed by AI that only runs after the user presses Confirm. */
export const aiPendingActions = pgTable(
  'ai_pending_actions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'cascade' }),
    actionType: aiActionType('action_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    expectedEventVersion: integer('expected_event_version'),
    status: aiActionStatus('status').notNull().default('PENDING'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    executedAt: timestamp('executed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_pending_actions_user_idx').on(t.userId, t.status)],
);

export const aiGiftRecommendations = pgTable(
  'ai_gift_recommendations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assignmentId: uuid('assignment_id')
      .notNull()
      .references(() => assignments.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    mode: text('mode').notNull().default('fresh'),
    recommendations: jsonb('recommendations').$type<unknown[]>().notNull(),
    researchSources: jsonb('research_sources').$type<{ url: string; retrievedAt: string }[]>(),
    model: text('model').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (t) => [index('ai_gift_recs_assignment_idx').on(t.assignmentId, t.createdAt)],
);

export type AiPendingActionRow = typeof aiPendingActions.$inferSelect;
export type AiConversationRow = typeof aiConversations.$inferSelect;
export type AiMessageRow = typeof aiMessages.$inferSelect;

export const ANONYMOUS_DIRECTIONS = ['TO_RECIPIENT', 'TO_SANTA'] as const;
export type AnonymousDirection = (typeof ANONYMOUS_DIRECTIONS)[number];
export const anonymousDirection = pgEnum('anonymous_direction', ANONYMOUS_DIRECTIONS);
export const anonymousDeliveryStatus = pgEnum('anonymous_delivery_status', [
  'PENDING',
  'DELIVERED',
  'FAILED',
]);

/**
 * Anonymous messages between a giver and the person they give to. TO_RECIPIENT
 * is written by the giver (who stays anonymous); TO_SANTA is the recipient's
 * reply. The relay recreates messages through the bot, so no sender metadata
 * ever reaches the other side.
 */
export const anonymousMessages = pgTable(
  'anonymous_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assignmentId: uuid('assignment_id')
      .notNull()
      .references(() => assignments.id, { onDelete: 'cascade' }),
    direction: anonymousDirection('direction').notNull(),
    senderParticipantId: uuid('sender_participant_id')
      .notNull()
      .references(() => participants.id, { onDelete: 'cascade' }),
    recipientParticipantId: uuid('recipient_participant_id')
      .notNull()
      .references(() => participants.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    deliveryStatus: anonymousDeliveryStatus('delivery_status').notNull().default('PENDING'),
    aiAssisted: boolean('ai_assisted').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => [
    check('anonymous_messages_length', sql`char_length(${t.content}) between 1 and 1000`),
    check(
      'anonymous_messages_not_self',
      sql`${t.senderParticipantId} <> ${t.recipientParticipantId}`,
    ),
    index('anonymous_messages_sender_idx').on(t.senderParticipantId, t.createdAt),
    index('anonymous_messages_assignment_idx').on(t.assignmentId, t.createdAt),
    index('anonymous_messages_created_idx').on(t.createdAt),
  ],
);

/** The blocker refuses all further messages from the other party of this assignment. */
export const anonymousBlocks = pgTable(
  'anonymous_blocks',
  {
    assignmentId: uuid('assignment_id')
      .notNull()
      .references(() => assignments.id, { onDelete: 'cascade' }),
    blockerParticipantId: uuid('blocker_participant_id')
      .notNull()
      .references(() => participants.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.assignmentId, t.blockerParticipantId] })],
);

/** Reports survive message retention: the sender is remembered only for the mute threshold. */
export const anonymousReports = pgTable(
  'anonymous_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageId: uuid('message_id').references(() => anonymousMessages.id, { onDelete: 'set null' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    reporterParticipantId: uuid('reporter_participant_id')
      .notNull()
      .references(() => participants.id, { onDelete: 'cascade' }),
    reportedParticipantId: uuid('reported_participant_id')
      .notNull()
      .references(() => participants.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('anonymous_reports_reported_idx').on(t.eventId, t.reportedParticipantId),
    // One report per message per reporter. NULL message ids (after retention) are never compared.
    unique('anonymous_reports_once').on(t.messageId, t.reporterParticipantId),
  ],
);

export type AnonymousMessageRow = typeof anonymousMessages.$inferSelect;

/**
 * Organizer-defined draw restrictions (PLAN.md §15, §38): `giver` never draws
 * `excludedRecipient`. Couples are stored as two rows. Both sides must be
 * participants of the same event.
 */
export const exclusions = pgTable(
  'exclusions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    giverId: uuid('giver_id').notNull(),
    excludedRecipientId: uuid('excluded_recipient_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('exclusions_unique').on(t.eventId, t.giverId, t.excludedRecipientId),
    check('exclusions_no_self', sql`${t.giverId} <> ${t.excludedRecipientId}`),
    foreignKey({
      name: 'exclusions_giver_fk',
      columns: [t.eventId, t.giverId],
      foreignColumns: [participants.eventId, participants.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'exclusions_recipient_fk',
      columns: [t.eventId, t.excludedRecipientId],
      foreignColumns: [participants.eventId, participants.id],
    }).onDelete('cascade'),
  ],
);
