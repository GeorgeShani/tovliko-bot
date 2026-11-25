import { and, asc, count, eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import {
  events,
  eventOrganizers,
  groups,
  participants,
  users,
  type EventRow,
  type ParticipantRow,
} from '@/database/schema/index.js';
import type { ChatGateway } from '@/modules/dashboards/chat-gateway.js';
import type { Actor } from '@/modules/events/events.service.js';
import { AppError } from '@/shared/errors.js';

export interface JoinResult {
  event: EventRow;
  /** False when the user was already participating (idempotent repeat). */
  joined: boolean;
  count: number;
}

export interface ParticipantSummary {
  participantId: string;
  userId: string;
  firstName: string;
  username: string | null;
}

export interface ParticipantStats {
  participants: number;
  privateChatReady: number;
}

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Statuses in which people may still join, leave or be removed. */
const MEMBERSHIP_CHANGEABLE = ['REGISTRATION_OPEN', 'REGISTRATION_CLOSED'] as const;

export class ParticipantsService {
  constructor(
    private readonly db: Database,
    private readonly gateway: ChatGateway,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Explicit, idempotent registration (PLAN.md §12). The event must belong to
   * the chat the request came from and the user must be a member of it.
   */
  async join(input: { actor: Actor; eventId: string; chatId: number }): Promise<JoinResult> {
    await this.assertEventInChat(input.eventId, input.chatId);
    if (!(await this.gateway.isChatMember(input.chatId, input.actor.telegramId))) {
      throw new AppError('FORBIDDEN', 'Only members of the group can join.');
    }

    return this.db.transaction(async (tx) => {
      const event = await this.lockEvent(tx, input.eventId);
      if (event.status !== 'REGISTRATION_OPEN') {
        throw new AppError('INVALID_STATE', 'Registration is not open.');
      }
      if (event.registrationDeadline <= this.now()) {
        throw new AppError('INVALID_STATE', 'The registration deadline has passed.');
      }

      const [existing] = await tx
        .select()
        .from(participants)
        .where(
          and(eq(participants.eventId, event.id), eq(participants.userId, input.actor.userId)),
        );
      const active = await this.countActive(tx, event.id);

      if (existing?.status === 'ACTIVE') return { event, joined: false, count: active };
      if (existing?.status === 'REMOVED') {
        throw new AppError('FORBIDDEN', 'The organizer removed you from this event.');
      }
      if (event.maxParticipants != null && active >= event.maxParticipants) {
        throw new AppError('CONFLICT', 'This event is full.');
      }

      await tx
        .insert(participants)
        .values({ eventId: event.id, userId: input.actor.userId })
        .onConflictDoUpdate({
          target: [participants.eventId, participants.userId],
          set: { status: 'ACTIVE', updatedAt: sql`now()` },
        });
      return { event, joined: true, count: active + 1 };
    });
  }

  /** Leave before the draw. Idempotent: leaving twice is a no-op. */
  async leave(input: {
    actor: Actor;
    eventId: string;
    chatId: number;
  }): Promise<{ event: EventRow; left: boolean; count: number }> {
    await this.assertEventInChat(input.eventId, input.chatId);
    return this.db.transaction(async (tx) => {
      const event = await this.lockEvent(tx, input.eventId);
      this.assertMembershipChangeable(event);
      const rows = await tx
        .update(participants)
        .set({ status: 'LEFT', updatedAt: sql`now()` })
        .where(
          and(
            eq(participants.eventId, event.id),
            eq(participants.userId, input.actor.userId),
            eq(participants.status, 'ACTIVE'),
          ),
        )
        .returning({ id: participants.id });
      return { event, left: rows.length > 0, count: await this.countActive(tx, event.id) };
    });
  }

  /** Organizer removes a participant before the draw. */
  async remove(input: { actor: Actor; participantId: string }): Promise<EventRow> {
    const [target] = await this.db
      .select({ eventId: participants.eventId })
      .from(participants)
      .where(eq(participants.id, input.participantId));
    if (!target) throw new AppError('NOT_FOUND', 'Participant not found.');

    return this.db.transaction(async (tx) => {
      const event = await this.lockEvent(tx, target.eventId);
      const organizer = await tx
        .select({ userId: eventOrganizers.userId })
        .from(eventOrganizers)
        .where(
          and(
            eq(eventOrganizers.eventId, event.id),
            eq(eventOrganizers.userId, input.actor.userId),
          ),
        );
      if (organizer.length === 0) {
        throw new AppError('FORBIDDEN', 'Only the event organizer can do that.');
      }
      this.assertMembershipChangeable(event);
      await tx
        .update(participants)
        .set({ status: 'REMOVED', updatedAt: sql`now()` })
        .where(and(eq(participants.id, input.participantId), eq(participants.status, 'ACTIVE')));
      return event;
    });
  }

  async getActive(eventId: string, userId: string): Promise<ParticipantRow | undefined> {
    const [row] = await this.db
      .select()
      .from(participants)
      .where(
        and(
          eq(participants.eventId, eventId),
          eq(participants.userId, userId),
          eq(participants.status, 'ACTIVE'),
        ),
      );
    return row;
  }

  async list(eventId: string): Promise<ParticipantSummary[]> {
    return this.db
      .select({
        participantId: participants.id,
        userId: users.id,
        firstName: users.firstName,
        username: users.username,
      })
      .from(participants)
      .innerJoin(users, eq(users.id, participants.userId))
      .where(and(eq(participants.eventId, eventId), eq(participants.status, 'ACTIVE')))
      .orderBy(asc(participants.joinedAt));
  }

  async countActiveParticipants(eventId: string): Promise<number> {
    return this.countActive(this.db, eventId);
  }

  /** Aggregate numbers only: no identities, safe for organizer views. */
  async stats(eventId: string): Promise<ParticipantStats> {
    const [row] = await this.db
      .select({
        total: count(),
        ready: sql<number>`count(*) filter (where ${users.privateChatReady})`.mapWith(Number),
      })
      .from(participants)
      .innerJoin(users, eq(users.id, participants.userId))
      .where(and(eq(participants.eventId, eventId), eq(participants.status, 'ACTIVE')));
    return { participants: row?.total ?? 0, privateChatReady: row?.ready ?? 0 };
  }

  private async assertEventInChat(eventId: string, chatId: number): Promise<void> {
    const [row] = await this.db
      .select({ chatId: groups.telegramChatId })
      .from(events)
      .innerJoin(groups, eq(groups.id, events.groupId))
      .where(eq(events.id, eventId));
    if (!row) throw new AppError('NOT_FOUND', 'Event not found.');
    if (row.chatId !== chatId) {
      throw new AppError('FORBIDDEN', 'This event belongs to another group.');
    }
  }

  private async lockEvent(tx: Tx, eventId: string): Promise<EventRow> {
    const [event] = await tx.select().from(events).where(eq(events.id, eventId)).for('update');
    if (!event) throw new AppError('NOT_FOUND', 'Event not found.');
    return event;
  }

  private assertMembershipChangeable(event: EventRow): void {
    if (!(MEMBERSHIP_CHANGEABLE as readonly string[]).includes(event.status)) {
      throw new AppError(
        'INVALID_STATE',
        event.status === 'DRAW_COMPLETED'
          ? 'The names were already drawn, so participants can no longer change.'
          : 'Participants cannot change right now.',
      );
    }
  }

  private async countActive(db: Database | Tx, eventId: string): Promise<number> {
    const [row] = await db
      .select({ n: count() })
      .from(participants)
      .where(and(eq(participants.eventId, eventId), eq(participants.status, 'ACTIVE')));
    return row?.n ?? 0;
  }
}
