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
import { announceToGroup, enqueueNotifications } from '@/modules/notifications/outbox.js';
import { ArchiveService } from '@/modules/events/archive.service.js';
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
  ) {
    this.archiver = new ArchiveService(db);
  }

  private readonly archiver: ArchiveService;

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
    recurring?: boolean;
    excludePreviousRecipients?: boolean;
  }): Promise<EventRow> {
    return this.db.transaction(async (tx) => {
      const event = await this.lockForOrganizer(tx, input.eventId, input.actor);
      this.assertVersion(event, input.expectedVersion);
      // Repetition can still be switched on after the exchange; nothing else can.
      const onlyRecurring =
        input.recurring !== undefined &&
        input.aiEnabled === undefined &&
        input.aiWebSearchEnabled === undefined &&
        input.anonymousMessagingEnabled === undefined &&
        input.excludePreviousRecipients === undefined;
      const ended = onlyRecurring
        ? event.status === 'CANCELLED' || event.status === 'ARCHIVED'
        : FINAL_STATUSES.includes(event.status);
      if (ended) throw new AppError('INVALID_STATE', 'This event has ended.');
      if (input.excludePreviousRecipients !== undefined && !isEditableStatus(event.status)) {
        throw new AppError('INVALID_STATE', 'This can only change before the draw.');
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
          ...(input.recurring !== undefined ? { recurring: input.recurring } : {}),
          ...(input.excludePreviousRecipients !== undefined
            ? { excludePreviousRecipients: input.excludePreviousRecipients }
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

  /** Organizer archives a finished event; personal data is deleted (see ArchiveService). */
  async archive(input: {
    actor: Actor;
    eventId: string;
    expectedVersion: number;
  }): Promise<EventRow> {
    return this.db.transaction(async (tx) => {
      const event = await this.lockForOrganizer(tx, input.eventId, input.actor);
      this.assertVersion(event, input.expectedVersion);
      if (!canTransition(event.status, 'ARCHIVED')) {
        throw new AppError('INVALID_STATE', 'Only finished events can be archived.');
      }
      return (await this.archiver.archive(tx, event))!;
    });
  }

  /**
   * Prepare next year's edition of a finished event as a DRAFT in the same
   * group (recurring events). Settings and organizers are copied, dates move
   * one year ahead, and last year's pairings are excluded by default.
   * Without an actor (the scheduler) it quietly returns undefined when the
   * group is busy or gone or the edition already exists; organizers review
   * the draft and open registration themselves.
   */
  async createNextEdition(previousId: string, actor?: Actor): Promise<EventRow | undefined> {
    return this.db.transaction(async (tx) => {
      const refuse = (code: AppError['code'], message: string): undefined => {
        if (actor) throw new AppError(code, message);
        return undefined;
      };
      const [prev] = await tx.select().from(events).where(eq(events.id, previousId)).for('update');
      if (!prev) throw new AppError('NOT_FOUND', 'Event not found.');
      if (actor) {
        const [org] = await tx
          .select({ userId: eventOrganizers.userId })
          .from(eventOrganizers)
          .where(
            and(eq(eventOrganizers.eventId, prev.id), eq(eventOrganizers.userId, actor.userId)),
          );
        if (!org) throw new AppError('FORBIDDEN', 'Only the event organizer can do that.');
      }
      if (prev.status !== 'COMPLETED' && prev.status !== 'ARCHIVED') {
        return refuse('INVALID_STATE', 'Only a finished event can be repeated.');
      }
      const [successor] = await tx
        .select({ id: events.id })
        .from(events)
        .where(eq(events.previousEventId, prev.id));
      if (successor) return refuse('CONFLICT', "Next year's edition already exists.");
      const [group] = await tx
        .select()
        .from(groups)
        .where(eq(groups.id, prev.groupId))
        .for('update');
      if (!group?.isActive)
        return refuse('NOT_FOUND', 'Tovliko is not active in that group anymore.');
      const [active] = await tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.groupId, group.id), notInArray(events.status, [...FINAL_STATUSES])))
        .limit(1);
      if (active) return refuse('CONFLICT', 'This group already has an active Secret Santa event.');

      const now = this.now();
      let registrationDeadline = nextYear(prev.registrationDeadline);
      let exchangeDate = nextYear(prev.exchangeDate);
      // Started late (e.g. by hand after a long break): keep moving forward a year.
      while (registrationDeadline <= now) {
        registrationDeadline = nextYear(registrationDeadline);
        exchangeDate = nextYear(exchangeDate);
      }
      const [event] = await tx
        .insert(events)
        .values({
          groupId: group.id,
          organizerId: prev.organizerId,
          name: nextEditionName(prev.name, exchangeDate.getUTCFullYear()),
          description: prev.description,
          currency: prev.currency,
          budgetMinMinor: prev.budgetMinMinor,
          budgetMaxMinor: prev.budgetMaxMinor,
          registrationDeadline,
          exchangeDate,
          timezone: prev.timezone,
          minParticipants: prev.minParticipants,
          maxParticipants: prev.maxParticipants,
          anonymousMessagingEnabled: prev.anonymousMessagingEnabled,
          aiEnabled: prev.aiEnabled,
          aiWebSearchEnabled: prev.aiWebSearchEnabled,
          recurring: prev.recurring,
          previousEventId: prev.id,
          excludePreviousRecipients: true,
        })
        .returning();
      const organizers = await tx
        .select({ userId: eventOrganizers.userId })
        .from(eventOrganizers)
        .where(eq(eventOrganizers.eventId, prev.id));
      if (organizers.length > 0) {
        await tx
          .insert(eventOrganizers)
          .values(organizers.map((o) => ({ eventId: event!.id, userId: o.userId })));
      }
      await enqueueNotifications(
        tx,
        organizers.map((o) => ({
          eventId: event!.id,
          userId: o.userId,
          type: 'NEXT_EDITION_READY' as const,
          idempotencyKey: `next-edition:${event!.id}:${o.userId}`,
        })),
      );
      return event!;
    });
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

/** Same instant one calendar year later (Feb 29 becomes Feb 28). */
export function nextYear(date: Date): Date {
  const d = new Date(date);
  const month = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  if (d.getUTCMonth() !== month) d.setUTCDate(0);
  return d;
}

/** "Office Santa 2026" -> "Office Santa 2027"; names without a year are kept. */
export function nextEditionName(name: string, year: number): string {
  return name.replace(/\b(19|20)\d{2}\b/, String(year)).slice(0, 80);
}
