import { and, count, eq, notInArray, sql } from 'drizzle-orm';
import type { Database, DbExecutor } from '@/database/client.js';
import {
  eventOrganizers,
  events,
  groups,
  participants,
  type EventRow,
} from '@/database/schema/index.js';
import { AppError } from '@/shared/errors.js';
import { announceToGroup } from '@/modules/notifications/outbox.js';
import type { ChatGateway } from '@/modules/dashboards/chat-gateway.js';
import { eventConfigSchema, type EventConfig } from '@/modules/events/event-config.js';
import {
  FINAL_STATUSES,
  canTransition,
  isEditableStatus,
  type OrganizerTransitionTarget,
} from '@/modules/events/event-lifecycle.js';

/** Authenticated identity, resolved from the Telegram update (never from AI). */
export interface Actor {
  userId: string;
  telegramId: number;
}

export type EventSettingsPatch = Partial<
  Pick<
    EventConfig,
    | 'name'
    | 'description'
    | 'currency'
    | 'budgetMinMinor'
    | 'budgetMaxMinor'
    | 'registrationDeadline'
    | 'exchangeDate'
    | 'maxParticipants'
  >
>;

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

function validationError(issues: { path: PropertyKey[]; message: string }[]): AppError {
  return new AppError('VALIDATION', issues.map((i) => i.message).join('; '));
}

export class EventsService {
  constructor(
    private readonly db: Database,
    private readonly gateway: ChatGateway,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Create an event in DRAFT. Only administrators of the group may do so. */
  async createEvent(input: {
    actor: Actor;
    groupChatId: number;
    config: unknown;
  }): Promise<EventRow> {
    const parsed = eventConfigSchema({ requireFutureDeadlineAfter: this.now() }).safeParse(
      input.config,
    );
    if (!parsed.success) throw validationError(parsed.error.issues);
    const cfg = parsed.data;

    const [group] = await this.db
      .select()
      .from(groups)
      .where(eq(groups.telegramChatId, input.groupChatId))
      .limit(1);
    if (!group?.isActive) throw new AppError('NOT_FOUND', 'Tovliko is not active in that group.');

    if (!(await this.gateway.isChatAdmin(group.telegramChatId, input.actor.telegramId))) {
      throw new AppError('FORBIDDEN', 'Only group administrators can create events.');
    }

    return this.db.transaction(async (tx) => {
      // Serialize concurrent creations for the same group.
      await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, group.id)).for('update');
      const active = await tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.groupId, group.id), notInArray(events.status, [...FINAL_STATUSES])))
        .limit(1);
      if (active.length > 0) {
        throw new AppError('CONFLICT', 'This group already has an active Secret Santa event.');
      }

      const [event] = await tx
        .insert(events)
        .values({
          groupId: group.id,
          organizerId: input.actor.userId,
          name: cfg.name,
          description: cfg.description ?? null,
          currency: cfg.currency,
          budgetMinMinor: cfg.budgetMinMinor,
          budgetMaxMinor: cfg.budgetMaxMinor,
          registrationDeadline: cfg.registrationDeadline,
          exchangeDate: cfg.exchangeDate,
          timezone: cfg.timezone,
          minParticipants: cfg.minParticipants,
          maxParticipants: cfg.maxParticipants ?? null,
        })
        .returning();
      await tx.insert(eventOrganizers).values({ eventId: event!.id, userId: input.actor.userId });
      return event!;
    });
  }

  async getEvent(eventId: string): Promise<EventRow | undefined> {
    const rows = await this.db.select().from(events).where(eq(events.id, eventId)).limit(1);
    return rows[0];
  }

  async getActiveEventForGroup(groupId: string): Promise<EventRow | undefined> {
    const rows = await this.db
      .select()
      .from(events)
      .where(and(eq(events.groupId, groupId), notInArray(events.status, [...FINAL_STATUSES])))
      .limit(1);
    return rows[0];
  }

  async isOrganizer(eventId: string, userId: string): Promise<boolean> {
    const rows = await this.db
      .select({ userId: eventOrganizers.userId })
      .from(eventOrganizers)
      .where(and(eq(eventOrganizers.eventId, eventId), eq(eventOrganizers.userId, userId)))
      .limit(1);
    return rows.length > 0;
  }

  /** Throws unless the actor is an organizer of the event. */
  async assertOrganizer(eventId: string, actor: Actor): Promise<EventRow> {
    const event = await this.getEvent(eventId);
    if (!event) throw new AppError('NOT_FOUND', 'Event not found.');
    if (!(await this.isOrganizer(eventId, actor.userId))) {
      throw new AppError('FORBIDDEN', 'Only the event organizer can do that.');
    }
    return event;
  }

  /** Organizer lifecycle action, guarded by authorization, version and state. */
  async transition(input: {
    actor: Actor;
    eventId: string;
    to: OrganizerTransitionTarget;
    expectedVersion: number;
    acknowledgePostDrawCancel?: boolean;
  }): Promise<EventRow> {
    return this.db.transaction(async (tx) => {
      const event = await this.lockForOrganizer(tx, input.eventId, input.actor);
      this.assertVersion(event, input.expectedVersion);

      if (!canTransition(event.status, input.to)) {
        throw new AppError(
          'INVALID_STATE',
          `Cannot change status from ${event.status} to ${input.to}.`,
        );
      }
      if (
        event.status === 'DRAW_COMPLETED' &&
        input.to === 'CANCELLED' &&
        !input.acknowledgePostDrawCancel
      ) {
        throw new AppError(
          'INVALID_STATE',
          'The names were already drawn. Cancelling needs an explicit confirmation.',
        );
      }
      if (input.to === 'REGISTRATION_OPEN' && event.registrationDeadline <= this.now()) {
        throw new AppError(
          'INVALID_STATE',
          'The registration deadline has passed. Edit the deadline first.',
        );
      }

      const [updated] = await tx
        .update(events)
        .set({
          status: input.to,
          version: sql`${events.version} + 1`,
          updatedAt: sql`now()`,
          ...(input.to === 'COMPLETED' ? { completedAt: sql`now()` } : {}),
        })
        .where(eq(events.id, event.id))
        .returning();
      if (input.to === 'COMPLETED') await announceToGroup(tx, updated!, 'EVENT_COMPLETED');
      return updated!;
    });
  }

  /** Edit event settings before the draw. */
  async updateSettings(input: {
    actor: Actor;
    eventId: string;
    expectedVersion: number;
    patch: EventSettingsPatch;
  }): Promise<EventRow> {
    return this.db.transaction(async (tx) => {
      const event = await this.lockForOrganizer(tx, input.eventId, input.actor);
      this.assertVersion(event, input.expectedVersion);
      if (!isEditableStatus(event.status)) {
        throw new AppError('INVALID_STATE', 'Settings can no longer be changed.');
      }

      const cfg = await this.validateSettings(tx, event, input.patch);

      const [updated] = await tx
        .update(events)
        .set({
          name: cfg.name,
          description: cfg.description ?? null,
          currency: cfg.currency,
          budgetMinMinor: cfg.budgetMinMinor,
          budgetMaxMinor: cfg.budgetMaxMinor,
          registrationDeadline: cfg.registrationDeadline,
          exchangeDate: cfg.exchangeDate,
          maxParticipants: cfg.maxParticipants ?? null,
          version: sql`${events.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(eq(events.id, event.id))
        .returning();
      return updated!;
    });
  }

  /** Organizer's AI preferences for the event (PLAN.md §10, item 13). */
  async setAiOptions(input: {
    actor: Actor;
    eventId: string;
    expectedVersion: number;
    aiEnabled?: boolean;
    aiWebSearchEnabled?: boolean;
    anonymousMessagingEnabled?: boolean;
  }): Promise<EventRow> {
    return this.db.transaction(async (tx) => {
      const event = await this.lockForOrganizer(tx, input.eventId, input.actor);
      this.assertVersion(event, input.expectedVersion);
      if (FINAL_STATUSES.includes(event.status)) {
        throw new AppError('INVALID_STATE', 'This event has ended.');
      }
      const [updated] = await tx
        .update(events)
        .set({
          ...(input.aiEnabled !== undefined ? { aiEnabled: input.aiEnabled } : {}),
          ...(input.aiWebSearchEnabled !== undefined
            ? { aiWebSearchEnabled: input.aiWebSearchEnabled }
            : {}),
          ...(input.anonymousMessagingEnabled !== undefined
            ? { anonymousMessagingEnabled: input.anonymousMessagingEnabled }
            : {}),
          version: sql`${events.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(eq(events.id, event.id))
        .returning();
      return updated!;
    });
  }

  /** Validate an edit without applying it (used to preview AI-proposed changes). */
  async previewSettings(input: {
    actor: Actor;
    eventId: string;
    patch: EventSettingsPatch;
  }): Promise<{ event: EventRow; config: EventConfig }> {
    const event = await this.assertOrganizer(input.eventId, input.actor);
    if (!isEditableStatus(event.status)) {
      throw new AppError('INVALID_STATE', 'Settings can no longer be changed.');
    }
    return { event, config: await this.validateSettings(this.db, event, input.patch) };
  }

  /** Active events the user organizes, oldest first. */
  async listOrganizedActive(userId: string): Promise<EventRow[]> {
    const rows = await this.db
      .select({ event: events })
      .from(eventOrganizers)
      .innerJoin(events, eq(events.id, eventOrganizers.eventId))
      .where(
        and(eq(eventOrganizers.userId, userId), notInArray(events.status, [...FINAL_STATUSES])),
      );
    return rows.map((r) => r.event).sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
  }

  /** Merge a patch into the event, validate it, and check it against current participants. */
  private async validateSettings(
    executor: DbExecutor,
    event: EventRow,
    patch: EventSettingsPatch,
  ): Promise<EventConfig> {
    const deadlineChanged =
      patch.registrationDeadline !== undefined &&
      patch.registrationDeadline.getTime() !== event.registrationDeadline.getTime();
    const parsed = eventConfigSchema(
      deadlineChanged ? { requireFutureDeadlineAfter: this.now() } : {},
    ).safeParse({
      name: event.name,
      description: event.description,
      currency: event.currency,
      budgetMinMinor: event.budgetMinMinor,
      budgetMaxMinor: event.budgetMaxMinor,
      registrationDeadline: event.registrationDeadline,
      exchangeDate: event.exchangeDate,
      timezone: event.timezone,
      minParticipants: event.minParticipants,
      maxParticipants: event.maxParticipants,
      ...patch,
    });
    if (!parsed.success) throw validationError(parsed.error.issues);
    const cfg = parsed.data;
    if (cfg.maxParticipants != null) {
      const [row] = await executor
        .select({ n: count() })
        .from(participants)
        .where(and(eq(participants.eventId, event.id), eq(participants.status, 'ACTIVE')));
      if (cfg.maxParticipants < (row?.n ?? 0)) {
        throw new AppError(
          'VALIDATION',
          `The limit is below the current number of participants (${row?.n}).`,
        );
      }
    }
    return cfg;
  }

  private async lockForOrganizer(tx: Tx, eventId: string, actor: Actor): Promise<EventRow> {
    const [event] = await tx.select().from(events).where(eq(events.id, eventId)).for('update');
    if (!event) throw new AppError('NOT_FOUND', 'Event not found.');
    const organizer = await tx
      .select({ userId: eventOrganizers.userId })
      .from(eventOrganizers)
      .where(and(eq(eventOrganizers.eventId, eventId), eq(eventOrganizers.userId, actor.userId)))
      .limit(1);
    if (organizer.length === 0) {
      throw new AppError('FORBIDDEN', 'Only the event organizer can do that.');
    }
    return event;
  }

  private assertVersion(event: EventRow, expected: number): void {
    if (event.version !== expected) {
      throw new AppError('STALE', 'This panel is out of date. Please reopen it.');
    }
  }
}
