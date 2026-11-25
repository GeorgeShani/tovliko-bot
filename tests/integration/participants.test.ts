import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@/database/client.js';
import { runMigrations } from '@/database/migrate.js';
import { events, groups, invitations, users } from '@/database/schema/index.js';
import { EventsService, type Actor } from '@/modules/events/events.service.js';
import { GroupsService } from '@/modules/groups/groups.service.js';
import {
  INVITE_MAX_USES,
  INVITE_TTL_MS,
  InvitationsService,
  hashToken,
} from '@/modules/invitations/invitations.service.js';
import { ParticipantsService } from '@/modules/participants/participants.service.js';
import { UsersService } from '@/modules/users/users.service.js';
import { FakeGateway } from '../fixtures/fake-gateway.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('participants & invitations (PostgreSQL)', () => {
  const { db, pool } = createDatabase(url ?? '');
  const gateway = new FakeGateway();
  const now = new Date('2026-12-01T00:00:00Z');
  const eventsSvc = new EventsService(db, gateway, () => now);
  const participantsSvc = new ParticipantsService(db, gateway, () => now);
  const invitationsSvc = new InvitationsService(db, participantsSvc, () => now);
  const groupsSvc = new GroupsService(db, { timezone: 'Asia/Tbilisi', currency: 'GEL' });
  const usersSvc = new UsersService(db);

  const run = Date.now() % 1_000_000_000;
  const chatId = -(2_000_000_000_000 + run);
  const otherChatId = chatId - 1;
  let nextTg = 9_000_000_000 + run * 10;
  const createdTg: number[] = [];
  const groupIds: string[] = [];

  let organizer: Actor;
  let eventId: string;

  async function newUser(name: string, inGroup = true): Promise<Actor> {
    const telegramId = nextTg++;
    createdTg.push(telegramId);
    const u = await usersSvc.upsertFromTelegram({ telegramId, firstName: name });
    if (inGroup) gateway.members.add(`${chatId}:${telegramId}`);
    return { userId: u.id, telegramId };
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

  async function openEvent() {
    const draft = await eventsSvc.createEvent({
      actor: organizer,
      groupChatId: chatId,
      config: config(),
    });
    const open = await eventsSvc.transition({
      actor: organizer,
      eventId: draft.id,
      to: 'REGISTRATION_OPEN',
      expectedVersion: draft.version,
    });
    eventId = open.id;
    return open;
  }

  async function cancelCurrent() {
    const [e] = await db.select().from(events).where(eq(events.id, eventId));
    await eventsSvc.transition({
      actor: organizer,
      eventId,
      to: 'CANCELLED',
      expectedVersion: e!.version,
    });
  }

  beforeAll(async () => {
    await runMigrations(db);
    const g1 = await groupsSvc.register(chatId, 'Participants Test');
    const g2 = await groupsSvc.register(otherChatId, 'Other Group');
    groupIds.push(g1.id, g2.id);
    organizer = await newUser('Organizer');
    gateway.admins.add(`${chatId}:${organizer.telegramId}`);
  });

  afterAll(async () => {
    for (const id of groupIds) {
      await db.delete(events).where(eq(events.groupId, id)); // cascades participants/invitations
      await db.delete(groups).where(eq(groups.id, id));
    }
    for (const tg of createdTg) await db.delete(users).where(eq(users.telegramId, tg));
    await pool.end();
  });

  describe('joining', () => {
    it('requires an open event', async () => {
      const draft = await eventsSvc.createEvent({
        actor: organizer,
        groupChatId: chatId,
        config: config(),
      });
      const u = await newUser('Early');
      await expect(
        participantsSvc.join({ actor: u, eventId: draft.id, chatId }),
      ).rejects.toMatchObject({ code: 'INVALID_STATE' });
      eventId = draft.id;
      await cancelCurrent();
    });

    it('joins once, idempotently, and counts participants', async () => {
      await openEvent();
      const a = await newUser('Ann');
      const first = await participantsSvc.join({ actor: a, eventId, chatId });
      expect(first).toMatchObject({ joined: true, count: 1 });
      const again = await participantsSvc.join({ actor: a, eventId, chatId });
      expect(again).toMatchObject({ joined: false, count: 1 });
      expect(await participantsSvc.countActiveParticipants(eventId)).toBe(1);
    });

    it('requires group membership', async () => {
      const outsider = await newUser('Outsider', false);
      await expect(
        participantsSvc.join({ actor: outsider, eventId, chatId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('rejects an event from another group (cross-group access)', async () => {
      const u = await newUser('Cross');
      gateway.members.add(`${otherChatId}:${u.telegramId}`);
      await expect(
        participantsSvc.join({ actor: u, eventId, chatId: otherChatId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('enforces the registration deadline', async () => {
      const late = new ParticipantsService(db, gateway, () => new Date('2026-12-11T00:00:00Z'));
      const u = await newUser('Late');
      await expect(late.join({ actor: u, eventId, chatId })).rejects.toMatchObject({
        code: 'INVALID_STATE',
      });
    });

    it('enforces the participant limit, even under concurrency', async () => {
      await cancelCurrent();
      const draft = await eventsSvc.createEvent({
        actor: organizer,
        groupChatId: chatId,
        config: config({ maxParticipants: 3 }),
      });
      await eventsSvc.transition({
        actor: organizer,
        eventId: draft.id,
        to: 'REGISTRATION_OPEN',
        expectedVersion: draft.version,
      });
      eventId = draft.id;
      const users5 = await Promise.all(['A', 'B', 'C', 'D', 'E'].map((n) => newUser(n)));
      const results = await Promise.allSettled(
        users5.map((u) => participantsSvc.join({ actor: u, eventId, chatId })),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected).toHaveLength(2);
      expect(rejected.every((r) => (r.reason as { code: string }).code === 'CONFLICT')).toBe(true);
      expect(await participantsSvc.countActiveParticipants(eventId)).toBe(3);
    });

    it('concurrent duplicate joins create a single participant', async () => {
      await cancelCurrent();
      await openEvent();
      const u = await newUser('Twin');
      await Promise.all([
        participantsSvc.join({ actor: u, eventId, chatId }),
        participantsSvc.join({ actor: u, eventId, chatId }),
        participantsSvc.join({ actor: u, eventId, chatId }),
      ]);
      expect(await participantsSvc.countActiveParticipants(eventId)).toBe(1);
    });

    it('blocks lowering the limit below the current participants', async () => {
      const u = await newUser('Second');
      await participantsSvc.join({ actor: u, eventId, chatId });
      const [e] = await db.select().from(events).where(eq(events.id, eventId));
      await expect(
        eventsSvc.updateSettings({
          actor: organizer,
          eventId,
          expectedVersion: e!.version,
          patch: { maxParticipants: 1 },
        }),
      ).rejects.toThrow(/below/i);
    });
  });

  describe('leaving and removal', () => {
    it('leaves, is idempotent, and can rejoin', async () => {
      const u = await newUser('Leaver');
      await participantsSvc.join({ actor: u, eventId, chatId });
      const before = await participantsSvc.countActiveParticipants(eventId);
      expect(await participantsSvc.leave({ actor: u, eventId, chatId })).toMatchObject({
        left: true,
        count: before - 1,
      });
      expect(await participantsSvc.leave({ actor: u, eventId, chatId })).toMatchObject({
        left: false,
      });
      expect(await participantsSvc.join({ actor: u, eventId, chatId })).toMatchObject({
        joined: true,
      });
    });

    it('only organizers can remove, removed users cannot rejoin', async () => {
      const victim = await newUser('Victim');
      const bystander = await newUser('Bystander');
      await participantsSvc.join({ actor: victim, eventId, chatId });
      const [p] = await participantsSvc
        .list(eventId)
        .then((l) => l.filter((x) => x.userId === victim.userId));

      await expect(
        participantsSvc.remove({ actor: bystander, participantId: p!.participantId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await participantsSvc.remove({ actor: organizer, participantId: p!.participantId });
      expect(await participantsSvc.getActive(eventId, victim.userId)).toBeUndefined();
      await expect(participantsSvc.join({ actor: victim, eventId, chatId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });

    it('freezes membership after the draw', async () => {
      const u = await newUser('Frozen');
      await participantsSvc.join({ actor: u, eventId, chatId });
      await db.update(events).set({ status: 'DRAW_COMPLETED' }).where(eq(events.id, eventId));
      await expect(participantsSvc.leave({ actor: u, eventId, chatId })).rejects.toMatchObject({
        code: 'INVALID_STATE',
      });
      const [p] = await participantsSvc
        .list(eventId)
        .then((l) => l.filter((x) => x.userId === u.userId));
      await expect(
        participantsSvc.remove({ actor: organizer, participantId: p!.participantId }),
      ).rejects.toMatchObject({ code: 'INVALID_STATE' });
      await db.update(events).set({ status: 'REGISTRATION_OPEN' }).where(eq(events.id, eventId));
    });
  });

  describe('readiness tracking', () => {
    it('reports aggregate private-chat readiness without identities', async () => {
      const ready = await newUser('Ready');
      await participantsSvc.join({ actor: ready, eventId, chatId });
      await usersSvc.setPrivateChat(ready.userId, ready.telegramId, true);
      const stats = await participantsSvc.stats(eventId);
      expect(stats.participants).toBeGreaterThan(0);
      expect(stats.privateChatReady).toBeGreaterThanOrEqual(1);
      expect(Object.keys(stats).sort()).toEqual(['participants', 'privateChatReady']);
      await usersSvc.markPrivateChatBlocked(ready.telegramId);
      const after = await participantsSvc.stats(eventId);
      expect(after.privateChatReady).toBe(stats.privateChatReady - 1);
    });
  });

  describe('invitation tokens', () => {
    it('are issued only to active participants', async () => {
      const stranger = await newUser('Stranger');
      await expect(
        invitationsSvc.issueForParticipant({ eventId, userId: stranger.userId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('resolve to the event for the user they were issued to', async () => {
      const u = await newUser('Invitee');
      await participantsSvc.join({ actor: u, eventId, chatId });
      const token = await invitationsSvc.issueForParticipant({ eventId, userId: u.userId });

      expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(`event_${token}`.length).toBeLessThanOrEqual(64);
      const [row] = await db
        .select()
        .from(invitations)
        .where(eq(invitations.tokenHash, hashToken(token)));
      expect(row?.tokenHash).not.toBe(token); // only the hash is stored

      expect(await invitationsSvc.redeem({ token, userId: u.userId })).toEqual({ eventId });
    });

    it('cannot be redeemed by another user, even a participant', async () => {
      const owner = await newUser('Owner');
      const thief = await newUser('Thief');
      await participantsSvc.join({ actor: owner, eventId, chatId });
      await participantsSvc.join({ actor: thief, eventId, chatId });
      const token = await invitationsSvc.issueForParticipant({ eventId, userId: owner.userId });
      await expect(invitationsSvc.redeem({ token, userId: thief.userId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('rejects malformed, unknown, expired, revoked and over-used tokens', async () => {
      const u = await newUser('Edge');
      await participantsSvc.join({ actor: u, eventId, chatId });
      await expect(invitationsSvc.redeem({ token: 'short', userId: u.userId })).rejects.toThrow();
      await expect(
        invitationsSvc.redeem({ token: 'a'.repeat(32), userId: u.userId }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const expiring = await invitationsSvc.issueForParticipant({ eventId, userId: u.userId });
      const later = new InvitationsService(
        db,
        participantsSvc,
        () => new Date(now.getTime() + INVITE_TTL_MS + 1000),
      );
      await expect(later.redeem({ token: expiring, userId: u.userId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });

      const revoked = await invitationsSvc.issueForParticipant({ eventId, userId: u.userId });
      await db
        .update(invitations)
        .set({ revokedAt: now })
        .where(eq(invitations.tokenHash, hashToken(revoked)));
      await expect(invitationsSvc.redeem({ token: revoked, userId: u.userId })).rejects.toThrow();

      const limited = await invitationsSvc.issueForParticipant({ eventId, userId: u.userId });
      for (let i = 0; i < INVITE_MAX_USES; i++) {
        await invitationsSvc.redeem({ token: limited, userId: u.userId });
      }
      await expect(invitationsSvc.redeem({ token: limited, userId: u.userId })).rejects.toThrow();
    });

    it('stop working once the participant left', async () => {
      const u = await newUser('Gone');
      await participantsSvc.join({ actor: u, eventId, chatId });
      const token = await invitationsSvc.issueForParticipant({ eventId, userId: u.userId });
      await participantsSvc.leave({ actor: u, eventId, chatId });
      await expect(invitationsSvc.redeem({ token, userId: u.userId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });
  });
});
