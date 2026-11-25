import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@/database/client.js';
import { runMigrations } from '@/database/migrate.js';
import { events, groups, users } from '@/database/schema/index.js';
import type { ChatGateway, EditResult, MessageView } from '@/modules/dashboards/chat-gateway.js';
import { DashboardsService } from '@/modules/dashboards/dashboards.service.js';
import { EventsService, type Actor } from '@/modules/events/events.service.js';
import { GroupsService } from '@/modules/groups/groups.service.js';
import { UsersService } from '@/modules/users/users.service.js';
import type { AppError } from '@/shared/errors.js';
import { createLogger } from '@/shared/logger.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

class FakeGateway implements ChatGateway {
  admins = new Set<string>();
  sent: { chatId: number; messageId: number; view: MessageView }[] = [];
  edits: { messageId: number; view: MessageView }[] = [];
  deleted: number[] = [];
  existing = new Set<number>();
  private next = 1000;

  async isChatAdmin(chatId: number, userId: number) {
    return this.admins.has(`${chatId}:${userId}`);
  }
  async sendMessage(chatId: number, view: MessageView) {
    const messageId = this.next++;
    this.sent.push({ chatId, messageId, view });
    this.existing.add(messageId);
    return messageId;
  }
  async editMessage(_c: number, messageId: number, view: MessageView): Promise<EditResult> {
    if (!this.existing.has(messageId)) return 'missing';
    this.edits.push({ messageId, view });
    return 'edited';
  }
  async deleteMessage(_c: number, messageId: number) {
    this.existing.delete(messageId);
    this.deleted.push(messageId);
  }
}

describe.skipIf(!url)('events (PostgreSQL)', () => {
  const { db, pool } = createDatabase(url ?? '');
  const gateway = new FakeGateway();
  const now = new Date('2026-12-01T00:00:00Z');
  const eventsSvc = new EventsService(db, gateway, () => now);
  const groupsSvc = new GroupsService(db, { timezone: 'Asia/Tbilisi', currency: 'GEL' });
  const usersSvc = new UsersService(db);
  const dashboards = new DashboardsService(
    db,
    gateway,
    () => 'TovlikoBot',
    createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test', APP_NAME: 'test' }),
  );

  const run = Date.now() % 1_000_000_000;
  const chatId = -(1_000_000_000_000 + run);
  const adminTg = 7_000_000_000 + run;
  const strangerTg = 8_000_000_000 + run;
  let admin: Actor;
  let stranger: Actor;
  let groupId: string;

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

  beforeAll(async () => {
    await runMigrations(db);
    const a = await usersSvc.upsertFromTelegram({ telegramId: adminTg, firstName: 'Admin' });
    const s = await usersSvc.upsertFromTelegram({ telegramId: strangerTg, firstName: 'Stranger' });
    admin = { userId: a.id, telegramId: adminTg };
    stranger = { userId: s.id, telegramId: strangerTg };
    groupId = (await groupsSvc.register(chatId, 'Test Group')).id;
    gateway.admins.add(`${chatId}:${adminTg}`);
  });

  afterAll(async () => {
    await db.delete(events).where(eq(events.groupId, groupId)); // cascades organizers/dashboards
    await db.delete(groups).where(eq(groups.id, groupId));
    await db.delete(users).where(eq(users.telegramId, adminTg));
    await db.delete(users).where(eq(users.telegramId, strangerTg));
    await pool.end();
  });

  it('only group admins can create events', async () => {
    await expect(
      eventsSvc.createEvent({ actor: stranger, groupChatId: chatId, config: config() }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects invalid config without writing anything', async () => {
    await expect(
      eventsSvc.createEvent({
        actor: admin,
        groupChatId: chatId,
        config: config({ budgetMaxMinor: 1 }),
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await eventsSvc.getActiveEventForGroup(groupId)).toBeUndefined();
  });

  let eventId: string;

  it('creates a DRAFT event with the creator as organizer', async () => {
    const event = await eventsSvc.createEvent({
      actor: admin,
      groupChatId: chatId,
      config: config(),
    });
    eventId = event.id;
    expect(event.status).toBe('DRAFT');
    expect(event.version).toBe(1);
    expect(await eventsSvc.isOrganizer(eventId, admin.userId)).toBe(true);
    expect(await eventsSvc.isOrganizer(eventId, stranger.userId)).toBe(false);
  });

  it('allows only one active event per group, even concurrently', async () => {
    const results = await Promise.allSettled([
      eventsSvc.createEvent({ actor: admin, groupChatId: chatId, config: config() }),
      eventsSvc.createEvent({ actor: admin, groupChatId: chatId, config: config() }),
    ]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    const err = (results[0] as PromiseRejectedResult).reason as AppError;
    expect(err.code).toBe('CONFLICT');
  });

  it('non-organizers cannot change state or settings', async () => {
    await expect(
      eventsSvc.transition({
        actor: stranger,
        eventId,
        to: 'REGISTRATION_OPEN',
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      eventsSvc.updateSettings({
        actor: stranger,
        eventId,
        expectedVersion: 1,
        patch: { name: 'Hacked' },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects stale versions (callback replay)', async () => {
    await expect(
      eventsSvc.transition({ actor: admin, eventId, to: 'REGISTRATION_OPEN', expectedVersion: 99 }),
    ).rejects.toMatchObject({ code: 'STALE' });
  });

  it('opens and closes registration, bumping the version', async () => {
    const open = await eventsSvc.transition({
      actor: admin,
      eventId,
      to: 'REGISTRATION_OPEN',
      expectedVersion: 1,
    });
    expect(open.status).toBe('REGISTRATION_OPEN');
    expect(open.version).toBe(2);
    // Replaying the same click now fails.
    await expect(
      eventsSvc.transition({ actor: admin, eventId, to: 'REGISTRATION_OPEN', expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: 'STALE' });
    const closed = await eventsSvc.transition({
      actor: admin,
      eventId,
      to: 'REGISTRATION_CLOSED',
      expectedVersion: 2,
    });
    expect(closed.status).toBe('REGISTRATION_CLOSED');
  });

  it('updates settings and validates the result', async () => {
    const updated = await eventsSvc.updateSettings({
      actor: admin,
      eventId,
      expectedVersion: 3,
      patch: { budgetMaxMinor: 12000, name: 'Friends 2026' },
    });
    expect(updated.budgetMaxMinor).toBe(12000);
    expect(updated.name).toBe('Friends 2026');
    await expect(
      eventsSvc.updateSettings({
        actor: admin,
        eventId,
        expectedVersion: 4,
        patch: { budgetMaxMinor: 100 },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('maintains and recovers the group dashboard', async () => {
    await dashboards.refresh(eventId);
    expect(gateway.sent).toHaveLength(1);
    const first = gateway.sent[0]!;
    expect(first.chatId).toBe(chatId);
    expect(first.view.text).toContain('Friends 2026');

    await dashboards.refresh(eventId); // edits in place
    expect(gateway.sent).toHaveLength(1);
    expect(gateway.edits).toHaveLength(1);

    gateway.existing.delete(first.messageId); // someone deleted it
    await dashboards.refresh(eventId); // recreated
    expect(gateway.sent).toHaveLength(2);

    await dashboards.repost(eventId); // /santa recovery
    expect(gateway.sent).toHaveLength(3);
    expect(gateway.deleted).toContain(gateway.sent[1]!.messageId);
  });

  it('cancels the event and frees the group for a new one', async () => {
    const [current] = await db.select().from(events).where(eq(events.id, eventId));
    const cancelled = await eventsSvc.transition({
      actor: admin,
      eventId,
      to: 'CANCELLED',
      expectedVersion: current!.version,
    });
    expect(cancelled.status).toBe('CANCELLED');
    await expect(
      eventsSvc.updateSettings({
        actor: admin,
        eventId,
        expectedVersion: cancelled.version,
        patch: { name: 'x' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const next = await eventsSvc.createEvent({
      actor: admin,
      groupChatId: chatId,
      config: config({ name: 'Round two' }),
    });
    expect(next.status).toBe('DRAFT');
  });
});
