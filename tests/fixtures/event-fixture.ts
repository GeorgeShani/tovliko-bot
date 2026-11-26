import { eq } from 'drizzle-orm';
import { createDatabase } from '@/database/client.js';
import { runMigrations } from '@/database/migrate.js';
import { events, groups, users, type EventRow } from '@/database/schema/index.js';
import type { RandomInt } from '@/modules/assignments/assignment-generator.js';
import { AssignmentsService } from '@/modules/assignments/assignments.service.js';
import { DrawService } from '@/modules/assignments/draw.service.js';
import { EventsService, type Actor } from '@/modules/events/events.service.js';
import { GroupsService } from '@/modules/groups/groups.service.js';
import { InvitationsService } from '@/modules/invitations/invitations.service.js';
import { ParticipantsService } from '@/modules/participants/participants.service.js';
import { PrivateSpaceService } from '@/modules/topics/private-space.service.js';
import { UsersService } from '@/modules/users/users.service.js';
import { WishlistsService } from '@/modules/wishlists/wishlists.service.js';
import type { AiConfig } from '@/ai/config.js';
import { createServices, type Services } from '@/services.js';
import { createLogger } from '@/shared/logger.js';
import { scriptedModel, type ScriptedModel } from './mock-ai.js';
import { FakeGateway } from './fake-gateway.js';

let sequence = 0;

/** Everything an integration test needs, wired against a real PostgreSQL and a fake Telegram. */
/** Defaults tuned for tests; every limit can be overridden per fixture. */
export function testAiConfig(over: Partial<AiConfig> = {}): AiConfig {
  const { limits, ...rest } = over;
  return {
    enabled: true,
    openAiApiKey: 'test-key',
    models: {
      assistant: 'mock-assistant',
      giftAdvisor: 'mock-gift',
      structured: 'mock-structured',
    },
    limits: {
      maxInputTokens: 8000,
      maxOutputTokens: 1500,
      maxSteps: 5,
      requestTimeoutMs: 5000,
      maxRequestsPerUserPerDay: 100,
      maxRequestsPerEventPerDay: 1000,
      maxConcurrentRequests: 5,
      monthlyBudgetUsd: 1000,
      maxWebSearchesPerUserPerDay: 5,
      ...limits,
    },
    webSearchEnabled: false,
    economyRouting: false,
    conversationRetentionDays: 30,
    historyMessages: 12,
    summaryTriggerMessages: 30,
    pendingActionTtlMs: 30 * 60_000,
    pricing: { 'mock-assistant': { inputPerMTok: 1, outputPerMTok: 2 } },
    fallbackPrice: { inputPerMTok: 1, outputPerMTok: 1 },
    adminTelegramIds: [],
    ...rest,
  };
}

export function createFixture(
  url: string,
  options: { random?: RandomInt; ai?: Partial<AiConfig> } = {},
) {
  const { db, pool } = createDatabase(url);
  const gateway = new FakeGateway();
  const clock = { now: new Date('2026-12-01T00:00:00Z') };
  const now = () => clock.now;
  const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test', APP_NAME: 'test' });

  const usersSvc = new UsersService(db);
  const groupsSvc = new GroupsService(db, { timezone: 'Asia/Tbilisi', currency: 'GEL' });
  const eventsSvc = new EventsService(db, gateway, now);
  const participants = new ParticipantsService(db, gateway, now);
  const assignments = new AssignmentsService(db);
  const draw = new DrawService(db, options.random);
  const wishlists = new WishlistsService(db, now);
  const privateSpace = new PrivateSpaceService(db, gateway, assignments, logger);
  const invitations = new InvitationsService(db, participants, now);

  // Full service graph wired to scripted mock models (no network, ever).
  const aiConfig = testAiConfig(options.ai);
  const mocks: Record<'assistant' | 'giftAdvisor' | 'structured', ScriptedModel> = {
    assistant: scriptedModel([{ text: 'ok' }]),
    giftAdvisor: scriptedModel([{ text: '{}' }]),
    structured: scriptedModel([{ text: '{}' }]),
  };
  const webTools = { value: {} as Record<string, never> };
  const app: Services = createServices({
    db,
    gateway,
    env: {
      DEFAULT_TIMEZONE: 'Asia/Tbilisi',
      DEFAULT_CURRENCY: 'GEL',
      DEFAULT_LANGUAGE: 'en',
      ANONYMOUS_MAX_PER_HOUR: 10,
      ANONYMOUS_MAX_PER_DAY: 40,
      ANONYMOUS_REPORT_MUTE_THRESHOLD: 3,
      ANONYMOUS_MESSAGE_RETENTION_DAYS: 90,
    },
    aiConfig,
    aiProvider: {
      models: {
        assistant: mocks.assistant.model,
        giftAdvisor: mocks.giftAdvisor.model,
        structured: mocks.structured.model,
      },
      ids: aiConfig.models,
      webSearchTools: () => webTools.value,
    },
    logger,
    botUsername: () => 'TovlikoTestBot',
  });

  const run = (Date.now() % 100_000) * 1000 + sequence++;
  const chatId = -(3_000_000_000_000 + run);
  let nextTg = 5_000_000_000 + run * 100;
  const createdTelegramIds: number[] = [];
  const groupIds: string[] = [];
  let organizer!: Actor;
  let counter = 0;

  async function newGroup(): Promise<{ chatId: number; id: string }> {
    const id = -(3_000_000_000_000 + run) - groupIds.length;
    const group = await groupsSvc.register(id, `Group ${id}`);
    groupIds.push(group.id);
    return { chatId: id, id: group.id };
  }

  /** A user who is a member of the main group; `ready` means they started the bot. */
  async function newUser(
    name?: string,
    opts: { ready?: boolean; inGroup?: boolean; ai?: boolean } = {},
  ) {
    const telegramId = nextTg++;
    createdTelegramIds.push(telegramId);
    const label = name ?? `User${++counter}`;
    const row = await usersSvc.upsertFromTelegram({ telegramId, firstName: label });
    if (opts.ai !== false) await usersSvc.setAiConsent(row.id, true);
    if (opts.inGroup !== false) gateway.members.add(`${chatId}:${telegramId}`);
    if (opts.ready !== false) await usersSvc.setPrivateChat(row.id, telegramId, true);
    return { actor: { userId: row.id, telegramId } as Actor, name: label };
  }

  const config = (over: object = {}) => ({
    name: 'Friends',
    currency: 'GEL',
    budgetMinMinor: 5000,
    budgetMaxMinor: 10000,
    registrationDeadline: new Date('2026-12-10T19:59:00Z'),
    exchangeDate: new Date('2026-12-25T19:59:00Z'),
    timezone: 'Asia/Tbilisi',
    ...over,
  });

  async function setup() {
    await runMigrations(db);
    const group = await groupsSvc.register(chatId, 'Fixture Group');
    groupIds.push(group.id);
    const org = await newUser('Organizer');
    organizer = org.actor;
    gateway.admins.add(`${chatId}:${org.actor.telegramId}`);
  }

  /** Create an event in the main group and open registration. */
  async function openEvent(over: object = {}): Promise<EventRow> {
    const draft = await eventsSvc.createEvent({
      actor: organizer,
      groupChatId: chatId,
      config: config(over),
    });
    return eventsSvc.transition({
      actor: organizer,
      eventId: draft.id,
      to: 'REGISTRATION_OPEN',
      expectedVersion: draft.version,
    });
  }

  async function joinAll(eventId: string, people: { actor: Actor }[]) {
    for (const p of people) await participants.join({ actor: p.actor, eventId, chatId });
  }

  /** Open an event with n freshly created ready participants. */
  async function eventWith(n: number, over: object = {}) {
    const event = await openEvent(over);
    const people = [];
    for (let i = 0; i < n; i++) people.push(await newUser());
    await joinAll(event.id, people);
    return { event, people };
  }

  async function cleanup() {
    for (const id of groupIds) {
      await db.delete(events).where(eq(events.groupId, id)); // cascades everything event-scoped
      await db.delete(groups).where(eq(groups.id, id));
    }
    for (const tg of createdTelegramIds) await db.delete(users).where(eq(users.telegramId, tg));
    await pool.end();
  }

  return {
    db,
    gateway,
    clock,
    logger,
    chatId,
    app,
    mocks,
    aiConfig,
    webTools,
    services: {
      users: usersSvc,
      groups: groupsSvc,
      events: eventsSvc,
      participants,
      assignments,
      draw,
      wishlists,
      privateSpace,
      invitations,
    },
    get organizer() {
      return organizer;
    },
    config,
    newGroup,
    newUser,
    setup,
    openEvent,
    joinAll,
    eventWith,
    cleanup,
  };
}

export type Fixture = ReturnType<typeof createFixture>;
