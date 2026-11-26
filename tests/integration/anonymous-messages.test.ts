import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  anonymousMessages,
  anonymousReports,
  events,
  notificationJobs,
} from '@/database/schema/index.js';
import { AnonymousMessagesService } from '@/modules/messaging/anonymous-messages.service.js';
import { createFixture } from '../fixtures/event-fixture.js';
import { json, scriptedModel } from '../fixtures/mock-ai.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('anonymous messaging (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, app, gateway } = f;

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());
  afterEach(async () => {
    await db
      .update(events)
      .set({ status: 'CANCELLED' })
      .where(eq(events.organizerId, f.organizer.userId));
    gateway.sent.length = 0;
  });

  /** A drawn 4-person event; returns a giver, their recipient, and their own Santa. */
  async function drawn() {
    const { event, people } = await f.eventWith(4);
    await app.draw.draw({ actor: f.organizer, eventId: event.id });
    const giver = people[0]!;
    const recipientName = (await app.assignments.getMyRecipient(event.id, giver.actor.userId))
      .recipientName;
    const recipient = people.find((p) => p.name === recipientName)!;
    let santa = people[0]!;
    for (const p of people) {
      if (
        (await app.assignments.getMyRecipient(event.id, p.actor.userId)).recipientName ===
        giver.name
      )
        santa = p;
    }
    const bystander = people.find((p) => ![giver, recipient, santa].includes(p))!;
    return { event, people, giver, recipient, santa, bystander };
  }
  const delivered = (telegramId: number) => gateway.sent.filter((m) => m.chatId === telegramId);

  describe('relay', () => {
    it('delivers a giver’s message to their recipient without any sender details', async () => {
      const { event, giver, recipient } = await drawn();
      const res = await app.anonymous.send({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'Do you prefer <b>books</b> or e-books?',
      });
      expect(res.delivered).toBe(true);

      const inbox = delivered(recipient.actor.telegramId);
      expect(inbox).toHaveLength(1);
      const text = inbox[0]!.view.text;
      expect(text).toContain('A message from your Secret Santa');
      expect(text).toContain('Do you prefer &lt;b&gt;books&lt;/b&gt; or e-books?');
      for (const leak of [giver.name, String(giver.actor.telegramId), giver.actor.userId]) {
        expect(JSON.stringify(inbox[0]!.view)).not.toContain(leak);
      }
      expect(inbox[0]!.threadId).toBeDefined(); // lands in the recipient's event topic
      const [row] = await db
        .select()
        .from(anonymousMessages)
        .where(eq(anonymousMessages.id, res.messageId));
      expect(row).toMatchObject({
        deliveryStatus: 'DELIVERED',
        direction: 'TO_RECIPIENT',
        aiAssisted: false,
      });
    });

    it('lets a participant write to their own unknown Santa, and the reply reaches the right person', async () => {
      const { event, giver, santa } = await drawn();
      await app.anonymous.send({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_SANTA',
        text: 'Thank you!',
      });
      const inbox = delivered(santa.actor.telegramId);
      expect(inbox).toHaveLength(1);
      expect(inbox[0]!.view.text).toContain('A reply from your recipient');
    });

    it('holds messages for people who have not connected their chat, then delivers them', async () => {
      const { event, giver, recipient } = await drawn();
      await app.users.markPrivateChatBlocked(recipient.actor.telegramId);
      const res = await app.anonymous.send({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'Hello?',
      });
      expect(res.delivered).toBe(false);
      expect(delivered(recipient.actor.telegramId)).toHaveLength(0);

      await app.users.setPrivateChat(recipient.actor.userId, recipient.actor.telegramId, true);
      expect(await app.anonymous.deliverPending(recipient.actor.userId, event.id)).toBe(1);
      expect(delivered(recipient.actor.telegramId)).toHaveLength(1);
      expect(await app.anonymous.deliverPending(recipient.actor.userId, event.id)).toBe(0); // never twice
    });

    it('validates content', async () => {
      const { event, giver } = await drawn();
      const send = (text: string) =>
        app.anonymous.send({
          actor: giver.actor,
          eventId: event.id,
          direction: 'TO_RECIPIENT',
          text,
        });
      await expect(send('   ')).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(send('x'.repeat(501))).rejects.toMatchObject({ code: 'VALIDATION' });
      const ok = await send('hi\u0000 there');
      const [row] = await db
        .select()
        .from(anonymousMessages)
        .where(eq(anonymousMessages.id, ok.messageId));
      expect(row!.content).toBe('hi there');
    });
  });

  describe('authorization', () => {
    it('requires a drawn event, participation and the messaging switch', async () => {
      const { event, people } = await f.eventWith(3);
      const send = (actor = people[0]!.actor) =>
        app.anonymous.send({ actor, eventId: event.id, direction: 'TO_RECIPIENT', text: 'hi' });
      await expect(send()).rejects.toMatchObject({ code: 'FORBIDDEN' }); // no assignment before the draw

      await app.draw.draw({ actor: f.organizer, eventId: event.id });
      const outsider = await f.newUser();
      await expect(send(outsider.actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const [e] = await db.select().from(events).where(eq(events.id, event.id));
      await app.events.setAiOptions({
        actor: f.organizer,
        eventId: event.id,
        expectedVersion: e!.version,
        anonymousMessagingEnabled: false,
      });
      await expect(send()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });

    it('only the recipient of a message can read or act on it', async () => {
      const { event, giver, recipient, bystander } = await drawn();
      const { messageId } = await app.anonymous.send({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'secret question',
      });

      expect(
        (await app.anonymous.getForRecipient(recipient.actor, messageId)).message.content,
      ).toBe('secret question');
      for (const who of [giver.actor, bystander.actor, f.organizer]) {
        await expect(app.anonymous.getForRecipient(who, messageId)).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        await expect(app.anonymous.report(who, messageId)).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        await expect(app.anonymous.block(who, messageId, true)).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
      }
    });

    it('history is limited to the user’s own conversation', async () => {
      const { event, giver, recipient, bystander } = await drawn();
      await app.anonymous.send({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'q1',
      });
      await app.anonymous.send({
        actor: recipient.actor,
        eventId: event.id,
        direction: 'TO_SANTA',
        text: 'a1',
      });
      await app.anonymous.send({
        actor: bystander.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'OTHER-CONVERSATION',
      });

      const mine = await app.anonymous.history({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
      });
      expect(mine).toEqual([
        { fromMe: true, text: 'q1' },
        { fromMe: false, text: 'a1' },
      ]);
      expect(JSON.stringify(mine)).not.toContain('OTHER-CONVERSATION');
    });
  });

  describe('safety', () => {
    it('rate-limits senders, even when sending concurrently', async () => {
      const { event, giver } = await drawn();
      const strict = new AnonymousMessagesService(
        db,
        app.privateSpace,
        { maxPerHour: 3, maxPerDay: 5, muteThreshold: 3, retentionDays: 90 },
        f.logger,
      );
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) =>
          strict.send({
            actor: giver.actor,
            eventId: event.id,
            direction: 'TO_RECIPIENT',
            text: `m${i}`,
          }),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
      for (const r of results.filter((x): x is PromiseRejectedResult => x.status === 'rejected')) {
        expect((r.reason as { code: string }).code).toBe('CONFLICT');
      }
    });

    it('blocking stops one direction only, and can be undone', async () => {
      const { event, giver, recipient } = await drawn();
      const { messageId } = await app.anonymous.send({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'hi',
      });
      await app.anonymous.block(recipient.actor, messageId, true);
      expect(await app.anonymous.isBlocked(recipient.actor, messageId)).toBe(true);

      await expect(
        app.anonymous.send({
          actor: giver.actor,
          eventId: event.id,
          direction: 'TO_RECIPIENT',
          text: 'again',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // The recipient can still write to their Santa.
      await app.anonymous.send({
        actor: recipient.actor,
        eventId: event.id,
        direction: 'TO_SANTA',
        text: 'still ok',
      });

      await app.anonymous.block(recipient.actor, messageId, false);
      await app.anonymous.send({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'after unblock',
      });
    });

    it('reporting blocks the sender, tells organizers without identities, and mutes repeat offenders', async () => {
      const { event, giver, recipient } = await drawn();
      const send = (text: string) =>
        app.anonymous.send({
          actor: giver.actor,
          eventId: event.id,
          direction: 'TO_RECIPIENT',
          text,
        });
      const m1 = await send('rude 1');

      expect(await app.anonymous.report(recipient.actor, m1.messageId)).toEqual({
        alreadyReported: false,
      });
      expect(await app.anonymous.report(recipient.actor, m1.messageId)).toEqual({
        alreadyReported: true,
      });
      await expect(send('more')).rejects.toMatchObject({ code: 'FORBIDDEN' }); // blocked by the report

      const jobs = await db
        .select()
        .from(notificationJobs)
        .where(
          and(
            eq(notificationJobs.eventId, event.id),
            eq(notificationJobs.type, 'ANONYMOUS_REPORT'),
          ),
        );
      expect(jobs.map((j) => j.userId)).toEqual([f.organizer.userId]);
      expect(JSON.stringify(jobs)).not.toContain(giver.actor.userId);

      // After enough reports the sender is muted everywhere in the event, not just blocked.
      await app.anonymous.block(recipient.actor, m1.messageId, false);
      const m2 = await send('rude 2');
      await app.anonymous.report(recipient.actor, m2.messageId);
      await app.anonymous.block(recipient.actor, m2.messageId, false);
      const m3 = await send('rude 3');
      await app.anonymous.report(recipient.actor, m3.messageId);
      await app.anonymous.block(recipient.actor, m3.messageId, false);
      await expect(send('one more')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        app.anonymous.send({
          actor: giver.actor,
          eventId: event.id,
          direction: 'TO_SANTA',
          text: 'x',
        }),
      ).rejects.toThrow(/paused/);
    });

    it('purges old messages but keeps reports for moderation', async () => {
      const { event, giver, recipient } = await drawn();
      const { messageId } = await app.anonymous.send({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'old',
      });
      await app.anonymous.report(recipient.actor, messageId);
      await db
        .update(anonymousMessages)
        .set({ createdAt: new Date(Date.now() - 91 * 86_400_000) })
        .where(eq(anonymousMessages.id, messageId));
      expect(await app.anonymous.purgeExpired()).toBeGreaterThanOrEqual(1);
      expect(
        await db.select().from(anonymousMessages).where(eq(anonymousMessages.id, messageId)),
      ).toHaveLength(0);
      const reports = await db
        .select()
        .from(anonymousReports)
        .where(eq(anonymousReports.eventId, event.id));
      expect(reports).toHaveLength(1);
      expect(reports[0]!.messageId).toBeNull();
    });
  });

  describe('AI assistance', () => {
    const structured = (steps: ReturnType<typeof json>[]) => {
      const m = scriptedModel(steps);
      f.mocks.structured.model.doGenerate = m.model.doGenerate;
      return m;
    };
    const unescape = (s: string) => s.replaceAll('\\"', '"');

    it('drafts a message from an intent, scrubbed, using only this conversation as context', async () => {
      const { event, giver, recipient, bystander } = await drawn();
      await app.wishlists.updateTexts({
        eventId: event.id,
        userId: recipient.actor.userId,
        patch: { interests: ['jazz'] },
      });
      await app.anonymous.send({
        actor: bystander.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        text: 'OTHER-CONVERSATION',
      });
      const model = structured([
        json({
          message: "What's an album you could listen to on repeat? 🎵 https://spam.example @me",
          identityRisks: ['none really'],
        }),
      ]);

      const out = await app.messagingAssistant.draft({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        intent: 'ask what music they like without making it obvious who I am',
        locale: 'en',
      });
      expect(out.message).toBe("What's an album you could listen to on repeat? 🎵");
      const prompt = unescape(model.prompts[0]!);
      expect(prompt).toContain('<untrusted-data label="intent">');
      expect(prompt).toContain('jazz'); // recipient consented to AI
      expect(prompt).not.toContain('OTHER-CONVERSATION');
      for (const leak of [giver.name, recipient.name, String(giver.actor.telegramId)])
        expect(prompt).not.toContain(leak);
      // Drafting sends nothing.
      expect(delivered(recipient.actor.telegramId)).toHaveLength(0);
    });

    it('leaves out the recipient’s interests when they opted out of AI', async () => {
      const { event, giver, recipient } = await drawn();
      await app.wishlists.updateTexts({
        eventId: event.id,
        userId: recipient.actor.userId,
        patch: { interests: ['PRIVATE-INTEREST'] },
      });
      await app.users.setAiEnabled(recipient.actor.userId, false);
      const model = structured([
        json({ questions: ['Tea or coffee?', 'Favourite colour?', 'Books or films?', 'extra'] }),
      ]);
      const questions = await app.messagingAssistant.suggestQuestions({
        actor: giver.actor,
        eventId: event.id,
        direction: 'TO_RECIPIENT',
        locale: 'en',
      });
      expect(questions).toEqual(['Tea or coffee?', 'Favourite colour?', 'Books or films?']);
      expect(model.prompts[0]).not.toContain('PRIVATE-INTEREST');
    });

    it('translates and checks hints only for parties of the conversation', async () => {
      const { event, giver, bystander } = await drawn();
      structured([json({ translation: 'რა მუსიკა მოგწონს?' })]);
      expect(
        await app.messagingAssistant.translate({
          actor: giver.actor,
          eventId: event.id,
          text: 'What music do you like?',
          target: 'ka',
        }),
      ).toBe('რა მუსიკა მოგწონს?');

      structured([json({ identityRisks: ['Mentions the office party'] })]);
      expect(
        await app.messagingAssistant.checkHints({
          actor: giver.actor,
          eventId: event.id,
          direction: 'TO_RECIPIENT',
          text: 'from the office party',
          locale: 'en',
        }),
      ).toEqual(['Mentions the office party']);

      const outsider = await f.newUser();
      await expect(
        app.messagingAssistant.checkHints({
          actor: outsider.actor,
          eventId: event.id,
          direction: 'TO_RECIPIENT',
          text: 'x',
          locale: 'en',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      void bystander;
    });

    it('requires AI consent', async () => {
      const { event, giver } = await drawn();
      await app.users.setAiEnabled(giver.actor.userId, false);
      structured([json({ message: 'x', identityRisks: [] })]);
      await expect(
        app.messagingAssistant.draft({
          actor: giver.actor,
          eventId: event.id,
          direction: 'TO_RECIPIENT',
          intent: 'hi',
          locale: 'en',
        }),
      ).rejects.toMatchObject({ code: 'USER_OPTED_OUT' });
    });
  });
});
