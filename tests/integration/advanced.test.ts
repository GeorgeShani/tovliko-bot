import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assignments,
  events,
  exclusions,
  notificationJobs,
  participants,
  wishlists,
} from '@/database/schema/index.js';
import { ReminderScheduler } from '@/jobs/scheduler.js';
import { ArchiveService } from '@/modules/events/archive.service.js';
import { AppError } from '@/shared/errors.js';
import { createFixture } from '../fixtures/event-fixture.js';

const url = process.env.TEST_DATABASE_URL;
const DAY = 86_400_000;

describe.skipIf(!url)('exclusions, recurring editions and archiving (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, app, services } = f;
  let groupId = '';

  beforeAll(async () => {
    await f.setup();
    groupId = (await services.groups.getByChatId(f.chatId))!.id;
  });
  afterAll(() => f.cleanup());
  afterEach(async () => {
    // Finish whatever the test left running so the next one may create an event.
    await db
      .update(events)
      .set({ status: 'CANCELLED' })
      .where(and(eq(events.groupId, groupId)));
  });

  const pidOf = async (eventId: string, userId: string) =>
    (await services.participants.getActive(eventId, userId))!.id;
  const pairsOf = async (eventId: string) =>
    db
      .select({ giverId: assignments.giverId, recipientId: assignments.recipientId })
      .from(assignments)
      .where(eq(assignments.eventId, eventId));

  describe('exclusions', () => {
    it('are respected by the draw (couples never draw each other)', async () => {
      for (let round = 0; round < 5; round++) {
        const { event, people } = await f.eventWith(6);
        const ids = await Promise.all(people.map((p) => pidOf(event.id, p.actor.userId)));
        for (const [a, b] of [
          [0, 1],
          [2, 3],
          [4, 5],
        ] as const) {
          await app.exclusions.add({
            actor: f.organizer,
            eventId: event.id,
            aParticipantId: ids[a]!,
            bParticipantId: ids[b]!,
            mutual: true,
          });
        }
        expect(await app.exclusions.list(event.id, f.organizer)).toHaveLength(3);
        await app.draw.draw({ actor: f.organizer, eventId: event.id });
        const pairs = await pairsOf(event.id);
        expect(pairs).toHaveLength(6);
        for (const [a, b] of [
          [0, 1],
          [2, 3],
          [4, 5],
        ] as const) {
          expect(pairs).not.toContainEqual({ giverId: ids[a], recipientId: ids[b] });
          expect(pairs).not.toContainEqual({ giverId: ids[b], recipientId: ids[a] });
        }
        await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.id, event.id));
      }
    });

    it('refuses a rule that makes the draw impossible, and only organizers may edit', async () => {
      const { event, people } = await f.eventWith(4);
      const ids = await Promise.all(people.map((p) => pidOf(event.id, p.actor.userId)));
      const rule = (a: number, b: number, mutual: boolean) =>
        app.exclusions.add({
          actor: f.organizer,
          eventId: event.id,
          aParticipantId: ids[a]!,
          bParticipantId: ids[b]!,
          mutual,
        });
      await rule(0, 1, true);
      await rule(0, 2, false);
      // Person 0 would have nobody left to give to.
      await expect(rule(0, 3, false)).rejects.toMatchObject({ code: 'VALIDATION' });
      expect(await app.exclusions.list(event.id, f.organizer)).toHaveLength(2);

      await expect(app.exclusions.list(event.id, people[0]!.actor)).rejects.toBeInstanceOf(
        AppError,
      );
      await expect(
        app.exclusions.remove({
          actor: people[0]!.actor,
          eventId: event.id,
          aParticipantId: ids[0]!,
          bParticipantId: ids[1]!,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await app.exclusions.remove({
        actor: f.organizer,
        eventId: event.id,
        aParticipantId: ids[1]!,
        bParticipantId: ids[0]!,
      });
      expect(await app.exclusions.list(event.id, f.organizer)).toHaveLength(1);
    });

    it('a draw that became impossible fails cleanly and changes nothing', async () => {
      const { event, people } = await f.eventWith(4);
      const ids = await Promise.all(people.map((p) => pidOf(event.id, p.actor.userId)));
      // Rules that are fine for four people…
      for (const other of [1, 2]) {
        await app.exclusions.add({
          actor: f.organizer,
          eventId: event.id,
          aParticipantId: ids[0]!,
          bParticipantId: ids[other]!,
          mutual: false,
        });
      }
      // …until person 3 leaves: person 0 then has nobody left.
      await services.participants.leave({
        actor: people[3]!.actor,
        eventId: event.id,
        chatId: f.chatId,
      });
      const before = (await services.events.getEvent(event.id))!;
      const err = await app.draw
        .draw({ actor: f.organizer, eventId: event.id })
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'INVALID_STATE' });
      expect((err as Error).message).toContain(people[0]!.name);
      expect(await pairsOf(event.id)).toHaveLength(0);
      expect((await services.events.getEvent(event.id))!.status).toBe(before.status);
    });

    it('cannot change after the draw', async () => {
      const { event, people } = await f.eventWith(4);
      const ids = await Promise.all(people.map((p) => pidOf(event.id, p.actor.userId)));
      await app.draw.draw({ actor: f.organizer, eventId: event.id });
      await expect(
        app.exclusions.add({
          actor: f.organizer,
          eventId: event.id,
          aParticipantId: ids[0]!,
          bParticipantId: ids[1]!,
          mutual: true,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });
  });

  describe('recurring events', () => {
    async function finishedEvent(n: number) {
      const { event, people } = await f.eventWith(n);
      await app.draw.draw({ actor: f.organizer, eventId: event.id });
      const drawn = (await services.events.getEvent(event.id))!;
      await services.events.transition({
        actor: f.organizer,
        eventId: event.id,
        to: 'COMPLETED',
        expectedVersion: drawn.version,
      });
      return { event, people };
    }

    it('next year copies the settings, moves the dates and tells the organizers', async () => {
      const { event } = await finishedEvent(3);
      const next = (await app.events.createNextEdition(event.id, f.organizer))!;
      expect(next.status).toBe('DRAFT');
      expect(next.previousEventId).toBe(event.id);
      expect(next.excludePreviousRecipients).toBe(true);
      expect(next.budgetMaxMinor).toBe(event.budgetMaxMinor);
      expect(next.exchangeDate.getTime() - event.exchangeDate.getTime()).toBeGreaterThanOrEqual(
        365 * DAY,
      );
      expect(await app.events.isOrganizer(next.id, f.organizer.userId)).toBe(true);
      const jobs = await db
        .select()
        .from(notificationJobs)
        .where(
          and(
            eq(notificationJobs.eventId, next.id),
            eq(notificationJobs.type, 'NEXT_EDITION_READY'),
          ),
        );
      expect(jobs).toHaveLength(1);
      // Only one successor per edition.
      await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.id, next.id));
      await expect(app.events.createNextEdition(event.id, f.organizer)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    });

    it("nobody gets last year's recipient again", async () => {
      for (let round = 0; round < 4; round++) {
        const { event, people } = await finishedEvent(4);
        const lastYear = new Map<string, string>();
        for (const p of people) {
          const mine = await app.assignments.getMyRecipient(event.id, p.actor.userId);
          lastYear.set(p.actor.userId, mine.recipientName);
        }
        const next = (await app.events.createNextEdition(event.id, f.organizer))!;
        await services.events.transition({
          actor: f.organizer,
          eventId: next.id,
          to: 'REGISTRATION_OPEN',
          expectedVersion: next.version,
        });
        await f.joinAll(next.id, people);
        await app.draw.draw({ actor: f.organizer, eventId: next.id });
        for (const p of people) {
          const mine = await app.assignments.getMyRecipient(next.id, p.actor.userId);
          expect(mine.recipientName).not.toBe(lastYear.get(p.actor.userId));
        }
        await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.id, next.id));
      }
    });

    it('the scheduler prepares the next edition of a recurring event once', async () => {
      const { event } = await finishedEvent(3);
      await db.update(events).set({ recurring: true }).where(eq(events.id, event.id));
      const clock = { now: new Date(event.exchangeDate.getTime() + 330 * DAY) };
      const scheduler = new ReminderScheduler(
        db,
        f.logger,
        {
          createNextEdition: (id) => app.events.createNextEdition(id),
          lifecycle: { archiveAfterDays: 3650, retentionDays: 3650, nextEditionLeadDays: 60 },
        },
        () => clock.now,
        { groupIds: [groupId] },
      );
      const first = await scheduler.tick();
      expect(first.editions).toBe(1);
      expect((await scheduler.tick()).editions).toBe(0);
      const [next] = await db.select().from(events).where(eq(events.previousEventId, event.id));
      expect(next?.recurring).toBe(true);
    });
  });

  describe('archiving', () => {
    it('deletes personal data but keeps the pairs until retention ends', async () => {
      const { event, people } = await f.eventWith(3);
      await services.wishlists.updateTexts({
        eventId: event.id,
        userId: people[0]!.actor.userId,
        patch: { preferences: 'Tea', restrictions: null, interests: ['tea'] },
      });
      await app.draw.draw({ actor: f.organizer, eventId: event.id });
      const drawn = (await services.events.getEvent(event.id))!;
      const done = await services.events.transition({
        actor: f.organizer,
        eventId: event.id,
        to: 'COMPLETED',
        expectedVersion: drawn.version,
      });
      await expect(
        app.events.archive({
          actor: people[1]!.actor,
          eventId: event.id,
          expectedVersion: done.version,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const archived = await app.events.archive({
        actor: f.organizer,
        eventId: event.id,
        expectedVersion: done.version,
      });
      expect(archived.status).toBe('ARCHIVED');
      expect(archived.archivedAt).not.toBeNull();
      const parts = await db
        .select({ id: participants.id })
        .from(participants)
        .where(eq(participants.eventId, event.id));
      const remainingWishlists = await db
        .select()
        .from(wishlists)
        .where(eq(wishlists.participantId, parts[0]!.id));
      expect(remainingWishlists).toHaveLength(0);
      expect(await pairsOf(event.id)).toHaveLength(3);

      const archive = new ArchiveService(db);
      const later = new Date(Date.now() + 500 * DAY);
      expect(await archive.purgeArchived(later, 400, [groupId])).toBeGreaterThanOrEqual(1);
      expect(await services.events.getEvent(event.id)).toBeUndefined();
    });

    it('archives finished events automatically after the grace period', async () => {
      const { event } = await f.eventWith(3);
      const open = (await services.events.getEvent(event.id))!;
      await services.events.transition({
        actor: f.organizer,
        eventId: event.id,
        to: 'CANCELLED',
        expectedVersion: open.version,
      });
      const archive = new ArchiveService(db);
      expect(await archive.archiveFinished(new Date(), 30, [groupId])).not.toContain(event.id);
      const ids = await archive.archiveFinished(new Date(Date.now() + 31 * DAY), 30, [groupId]);
      expect(ids).toContain(event.id);
      expect((await services.events.getEvent(event.id))!.status).toBe('ARCHIVED');
      expect(
        await db.select().from(exclusions).where(eq(exclusions.eventId, event.id)),
      ).toHaveLength(0);
    });
  });
});
