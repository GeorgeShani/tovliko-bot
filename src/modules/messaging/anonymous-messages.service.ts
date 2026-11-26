import { and, count, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database, DbTransaction } from '@/database/client.js';
import {
  anonymousBlocks,
  anonymousMessages,
  anonymousReports,
  assignments,
  eventOrganizers,
  events,
  participants,
  users,
  type AnonymousDirection,
  type AnonymousMessageRow,
  type EventRow,
} from '@/database/schema/index.js';
import { GatewayError } from '@/modules/dashboards/chat-gateway.js';
import type { Actor } from '@/modules/events/events.service.js';
import { renderIncomingMessage } from '@/modules/messaging/messaging-views.js';
import { resolveLocale } from '@/i18n/index.js';
import { enqueueNotifications } from '@/modules/notifications/outbox.js';
import type { PrivateSpaceService } from '@/modules/topics/private-space.service.js';
import { AppError } from '@/shared/errors.js';
import type { Logger } from '@/shared/logger.js';

export const MAX_MESSAGE_LENGTH = 500;

export interface MessagingConfig {
  maxPerHour: number;
  maxPerDay: number;
  muteThreshold: number;
  retentionDays: number;
}

/** One side of the giver ⇄ recipient conversation, resolved for the authenticated user. */
export interface Conversation {
  event: EventRow;
  assignmentId: string;
  direction: AnonymousDirection;
  senderParticipantId: string;
  recipientParticipantId: string;
  recipientUserId: string;
}

export interface SendResult {
  messageId: string;
  delivered: boolean;
}

/**
 * Anonymous relay (PLAN.md §24). Messages are recreated by the bot in the
 * recipient's own private space: no forwarding, no usernames, no Telegram ids.
 * Every operation is authorized from the authenticated user's own assignment.
 */
export class AnonymousMessagesService {
  constructor(
    private readonly db: Database,
    private readonly privateSpace: PrivateSpaceService,
    private readonly config: MessagingConfig,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * TO_RECIPIENT: the user writes, as a Secret Santa, to the person they give to.
   * TO_SANTA: the user writes to their own (unknown) Secret Santa.
   */
  async resolve(input: {
    actor: Actor;
    eventId: string;
    direction: AnonymousDirection;
  }): Promise<Conversation> {
    const me = alias(participants, 'me');
    const other = alias(participants, 'other');
    const iAmGiver = input.direction === 'TO_RECIPIENT';
    const [row] = await this.db
      .select({
        event: events,
        assignmentId: assignments.id,
        meId: me.id,
        otherId: other.id,
        otherUserId: other.userId,
      })
      .from(assignments)
      .innerJoin(events, eq(events.id, assignments.eventId))
      .innerJoin(me, eq(me.id, iAmGiver ? assignments.giverId : assignments.recipientId))
      .innerJoin(other, eq(other.id, iAmGiver ? assignments.recipientId : assignments.giverId))
      .where(
        and(
          eq(assignments.eventId, input.eventId),
          eq(me.userId, input.actor.userId),
          eq(me.status, 'ACTIVE'),
        ),
      );
    if (!row) throw new AppError('FORBIDDEN', 'You have nobody to message in this event yet.');
    if (row.event.status !== 'DRAW_COMPLETED') {
      throw new AppError('INVALID_STATE', 'Anonymous messages are available after the draw.');
    }
    if (!row.event.anonymousMessagingEnabled) {
      throw new AppError(
        'INVALID_STATE',
        'The organizer turned anonymous messages off for this event.',
      );
    }
    return {
      event: row.event,
      assignmentId: row.assignmentId,
      direction: input.direction,
      senderParticipantId: row.meId,
      recipientParticipantId: row.otherId,
      recipientUserId: row.otherUserId,
    };
  }

  /** Validate, rate-limit and store a message, then try to deliver it right away. */
  async send(input: {
    actor: Actor;
    eventId: string;
    direction: AnonymousDirection;
    text: string;
    aiAssisted?: boolean;
  }): Promise<SendResult> {
    const content = sanitize(input.text);
    if (!content) throw new AppError('VALIDATION', 'The message is empty.');
    if (content.length > MAX_MESSAGE_LENGTH) {
      throw new AppError('VALIDATION', `Please keep it under ${MAX_MESSAGE_LENGTH} characters.`);
    }
    const convo = await this.resolve(input);

    const message = await this.db.transaction(async (tx) => {
      // Serialize sends per sender so rate limits hold under concurrency.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`anon:${convo.senderParticipantId}`}, 0))`,
      );
      await this.assertMayMessage(tx, convo);
      const [row] = await tx
        .insert(anonymousMessages)
        .values({
          assignmentId: convo.assignmentId,
          direction: convo.direction,
          senderParticipantId: convo.senderParticipantId,
          recipientParticipantId: convo.recipientParticipantId,
          content,
          aiAssisted: input.aiAssisted ?? false,
        })
        .returning();
      return row!;
    });
    return {
      messageId: message.id,
      delivered: await this.deliver(message, convo.event.id, convo.recipientUserId),
    };
  }

  /** Deliver anything still waiting for this user (e.g. after they connect their private chat). */
  async deliverPending(userId: string, eventId: string): Promise<number> {
    const rows = await this.db
      .select({ message: anonymousMessages })
      .from(anonymousMessages)
      .innerJoin(participants, eq(participants.id, anonymousMessages.recipientParticipantId))
      .where(
        and(
          eq(participants.userId, userId),
          eq(participants.eventId, eventId),
          eq(anonymousMessages.deliveryStatus, 'PENDING'),
        ),
      )
      .orderBy(anonymousMessages.createdAt);
    let delivered = 0;
    for (const { message } of rows) {
      if (await this.deliver(message, eventId, userId)) delivered++;
    }
    return delivered;
  }

  /** A message as seen by its recipient (only they may load it). */
  async getForRecipient(
    actor: Actor,
    messageId: string,
  ): Promise<{ message: AnonymousMessageRow; eventId: string }> {
    const [row] = await this.db
      .select({ message: anonymousMessages, eventId: participants.eventId })
      .from(anonymousMessages)
      .innerJoin(participants, eq(participants.id, anonymousMessages.recipientParticipantId))
      .where(and(eq(anonymousMessages.id, messageId), eq(participants.userId, actor.userId)));
    if (!row) throw new AppError('NOT_FOUND', 'Message not found.');
    return row;
  }

  /** Whether the recipient of this message has blocked its sender. */
  async isBlocked(actor: Actor, messageId: string): Promise<boolean> {
    const { message } = await this.getForRecipient(actor, messageId);
    const [row] = await this.db
      .select({ n: count() })
      .from(anonymousBlocks)
      .where(
        and(
          eq(anonymousBlocks.assignmentId, message.assignmentId),
          eq(anonymousBlocks.blockerParticipantId, message.recipientParticipantId),
        ),
      );
    return (row?.n ?? 0) > 0;
  }

  /** The recipient of a message stops all further messages from the other side. */
  async block(actor: Actor, messageId: string, blocked: boolean): Promise<void> {
    const { message } = await this.getForRecipient(actor, messageId);
    if (blocked) {
      await this.db
        .insert(anonymousBlocks)
        .values({
          assignmentId: message.assignmentId,
          blockerParticipantId: message.recipientParticipantId,
        })
        .onConflictDoNothing();
    } else {
      await this.db
        .delete(anonymousBlocks)
        .where(
          and(
            eq(anonymousBlocks.assignmentId, message.assignmentId),
            eq(anonymousBlocks.blockerParticipantId, message.recipientParticipantId),
          ),
        );
    }
  }

  /**
   * Report a received message. The organizers are told *that* something was
   * reported, never who sent it; enough reports mute the sender automatically.
   */
  async report(actor: Actor, messageId: string): Promise<{ alreadyReported: boolean }> {
    const { message, eventId } = await this.getForRecipient(actor, messageId);
    return this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(anonymousReports)
        .values({
          messageId: message.id,
          eventId,
          reporterParticipantId: message.recipientParticipantId,
          reportedParticipantId: message.senderParticipantId,
        })
        .onConflictDoNothing()
        .returning({ id: anonymousReports.id });
      if (inserted.length === 0) return { alreadyReported: true };

      // Reporting also blocks the sender for the reporter.
      await tx
        .insert(anonymousBlocks)
        .values({
          assignmentId: message.assignmentId,
          blockerParticipantId: message.recipientParticipantId,
        })
        .onConflictDoNothing();

      const organizers = await tx
        .select({ userId: eventOrganizers.userId })
        .from(eventOrganizers)
        .where(eq(eventOrganizers.eventId, eventId));
      await enqueueNotifications(
        tx,
        organizers.map((o) => ({
          eventId,
          userId: o.userId,
          type: 'ANONYMOUS_REPORT' as const,
          idempotencyKey: `anon-report:${inserted[0]!.id}:${o.userId}`,
        })),
      );
      return { alreadyReported: false };
    });
  }

  /** Retention: delete message contents older than the configured number of days. */
  async purgeExpired(): Promise<number> {
    const cutoff = new Date(this.now().getTime() - this.config.retentionDays * 86_400_000);
    const rows = await this.db
      .delete(anonymousMessages)
      .where(lt(anonymousMessages.createdAt, cutoff))
      .returning({ id: anonymousMessages.id });
    return rows.length;
  }

  /** Recent messages of the user's own conversation (both directions), oldest first. */
  async history(input: {
    actor: Actor;
    eventId: string;
    direction: AnonymousDirection;
    limit?: number;
  }) {
    const convo = await this.resolve(input);
    const rows = await this.db
      .select({ direction: anonymousMessages.direction, content: anonymousMessages.content })
      .from(anonymousMessages)
      .where(eq(anonymousMessages.assignmentId, convo.assignmentId))
      .orderBy(desc(anonymousMessages.createdAt))
      .limit(input.limit ?? 6);
    return rows.reverse().map((r) => ({
      fromMe: r.direction === convo.direction,
      text: r.content,
    }));
  }

  private async assertMayMessage(tx: DbTransaction, convo: Conversation): Promise<void> {
    const [blocked] = await tx
      .select({ n: count() })
      .from(anonymousBlocks)
      .where(
        and(
          eq(anonymousBlocks.assignmentId, convo.assignmentId),
          eq(anonymousBlocks.blockerParticipantId, convo.recipientParticipantId),
        ),
      );
    if ((blocked?.n ?? 0) > 0) {
      throw new AppError('FORBIDDEN', 'They are not accepting anonymous messages right now.');
    }

    const [reports] = await tx
      .select({ n: count() })
      .from(anonymousReports)
      .where(
        and(
          eq(anonymousReports.eventId, convo.event.id),
          eq(anonymousReports.reportedParticipantId, convo.senderParticipantId),
        ),
      );
    if ((reports?.n ?? 0) >= this.config.muteThreshold) {
      throw new AppError('FORBIDDEN', 'Your anonymous messaging is paused because of reports.');
    }

    const now = this.now().getTime();
    const sentSince = async (ms: number) => {
      const [row] = await tx
        .select({ n: count() })
        .from(anonymousMessages)
        .where(
          and(
            eq(anonymousMessages.senderParticipantId, convo.senderParticipantId),
            gte(anonymousMessages.createdAt, new Date(now - ms)),
          ),
        );
      return row?.n ?? 0;
    };
    if ((await sentSince(3_600_000)) >= this.config.maxPerHour) {
      throw new AppError('CONFLICT', "You've sent a lot of messages. Please wait a bit.");
    }
    if ((await sentSince(86_400_000)) >= this.config.maxPerDay) {
      throw new AppError('CONFLICT', "You've reached today's message limit.");
    }
  }

  /** Recreate the message in the recipient's private space. Never throws for delivery problems. */
  private async deliver(
    message: AnonymousMessageRow,
    eventId: string,
    recipientUserId: string,
  ): Promise<boolean> {
    try {
      const [recipient] = await this.db.select().from(users).where(eq(users.id, recipientUserId));
      await this.privateSpace.sendToSpace(
        eventId,
        recipientUserId,
        renderIncomingMessage(message, { locale: resolveLocale(recipient) }),
      );
    } catch (err) {
      if (err instanceof GatewayError && err.kind === 'blocked') {
        await this.db
          .update(users)
          .set({ privateChatReady: false })
          .where(eq(users.id, recipientUserId));
      } else if (!(err instanceof AppError)) {
        this.logger.warn({ err, messageId: message.id }, 'Anonymous message delivery failed');
      }
      return false; // stays PENDING; delivered when they next open their space
    }
    await this.db
      .update(anonymousMessages)
      .set({ deliveryStatus: 'DELIVERED', deliveredAt: sql`now()` })
      .where(eq(anonymousMessages.id, message.id));
    return true;
  }
}

/** Plain text only: strip control characters and collapse runaway whitespace. */
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function sanitize(text: string): string {
  return text
    .replace(CONTROL_CHARS, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
