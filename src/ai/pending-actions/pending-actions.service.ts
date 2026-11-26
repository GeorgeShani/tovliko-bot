import { and, eq, gt, sql } from 'drizzle-orm';
import {
  payloadSchemas,
  type PayloadInput,
  type PayloadOf,
} from '@/ai/pending-actions/payloads.js';
import type { Database } from '@/database/client.js';
import { aiPendingActions, type AiActionType } from '@/database/schema/index.js';
import type { Actor } from '@/modules/events/events.service.js';
import { AppError } from '@/shared/errors.js';

export interface PendingView {
  id: string;
  type: AiActionType;
  preview: string;
}

export interface ExecutionContext<T extends AiActionType> {
  actor: Actor;
  payload: PayloadOf<T>;
  eventId: string | null;
  expectedEventVersion: number | null;
}

/** One deterministic executor per action type; each re-validates authorization itself. */
export type Executors = {
  [T in AiActionType]: (ctx: ExecutionContext<T>) => Promise<string>;
};

/**
 * Persistent confirmation system (PLAN.md §27). AI only *proposes*; nothing
 * runs until the authenticated owner confirms. Proposals are single-use,
 * expire, and are bound to the actor and event.
 */
export class PendingActionsService {
  constructor(
    private readonly db: Database,
    private readonly config: { pendingActionTtlMs: number },
    private readonly executors: Executors,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create<T extends AiActionType>(input: {
    actor: Actor;
    type: T;
    eventId?: string | null;
    payload: PayloadInput<T>;
    expectedEventVersion?: number | null;
  }): Promise<PendingView> {
    const parsed = payloadSchemas[input.type].safeParse(input.payload);
    if (!parsed.success) {
      throw new AppError('VALIDATION', parsed.error.issues[0]?.message ?? 'Invalid proposal.');
    }
    const [row] = await this.db
      .insert(aiPendingActions)
      .values({
        userId: input.actor.userId,
        eventId: input.eventId ?? null,
        actionType: input.type,
        payload: parsed.data as Record<string, unknown>,
        expectedEventVersion: input.expectedEventVersion ?? null,
        expiresAt: new Date(this.now().getTime() + this.config.pendingActionTtlMs),
      })
      .returning();
    return {
      id: row!.id,
      type: input.type,
      preview: (parsed.data as { preview: string }).preview,
    };
  }

  /** The preview of one of the actor's still-pending proposals (for the confirmation card). */
  async describe(input: { actor: Actor; id: string }): Promise<PendingView | undefined> {
    const [row] = await this.db
      .select()
      .from(aiPendingActions)
      .where(
        and(
          eq(aiPendingActions.id, input.id),
          eq(aiPendingActions.userId, input.actor.userId),
          eq(aiPendingActions.status, 'PENDING'),
        ),
      );
    if (!row) return undefined;
    return {
      id: row.id,
      type: row.actionType,
      preview: (row.payload as { preview?: string }).preview ?? '',
    };
  }

  /** Execute a proposal exactly once, as its owner. */
  async confirm(input: { actor: Actor; id: string }): Promise<{ message: string }> {
    // Atomic claim: only one concurrent confirm can win, and only while valid.
    const [claimed] = await this.db
      .update(aiPendingActions)
      .set({ status: 'EXECUTING' })
      .where(
        and(
          eq(aiPendingActions.id, input.id),
          eq(aiPendingActions.userId, input.actor.userId),
          eq(aiPendingActions.status, 'PENDING'),
          gt(aiPendingActions.expiresAt, this.now()),
        ),
      )
      .returning();
    if (!claimed) throw await this.explainRejection(input);

    try {
      const executor = this.executors[claimed.actionType] as (
        ctx: ExecutionContext<AiActionType>,
      ) => Promise<string>;
      const payload = payloadSchemas[claimed.actionType].parse(claimed.payload);
      const message = await executor({
        actor: input.actor,
        payload: payload as never,
        eventId: claimed.eventId,
        expectedEventVersion: claimed.expectedEventVersion,
      });
      await this.finish(claimed.id, 'COMPLETED');
      return { message };
    } catch (err) {
      await this.finish(claimed.id, 'FAILED');
      throw err;
    }
  }

  async cancel(input: { actor: Actor; id: string }): Promise<void> {
    const rows = await this.db
      .update(aiPendingActions)
      .set({ status: 'CANCELLED' })
      .where(
        and(
          eq(aiPendingActions.id, input.id),
          eq(aiPendingActions.userId, input.actor.userId),
          eq(aiPendingActions.status, 'PENDING'),
        ),
      )
      .returning({ id: aiPendingActions.id });
    if (rows.length === 0) throw await this.explainRejection(input);
  }

  private async finish(id: string, status: 'COMPLETED' | 'FAILED'): Promise<void> {
    await this.db
      .update(aiPendingActions)
      .set({ status, executedAt: sql`now()` })
      .where(eq(aiPendingActions.id, id));
  }

  private async explainRejection(input: { actor: Actor; id: string }): Promise<AppError> {
    const [row] = await this.db
      .select()
      .from(aiPendingActions)
      .where(eq(aiPendingActions.id, input.id));
    // Unknown id and someone else's id look identical: no enumeration.
    if (!row || row.userId !== input.actor.userId) {
      return new AppError('NOT_FOUND', 'This proposal is no longer available.');
    }
    if (row.status === 'PENDING') {
      await this.db
        .update(aiPendingActions)
        .set({ status: 'EXPIRED' })
        .where(and(eq(aiPendingActions.id, row.id), eq(aiPendingActions.status, 'PENDING')));
      return new AppError('INVALID_STATE', 'This proposal expired. Please ask me again.');
    }
    if (row.status === 'CANCELLED') return new AppError('CONFLICT', 'That proposal was cancelled.');
    if (row.status === 'EXPIRED') {
      return new AppError('INVALID_STATE', 'This proposal expired. Please ask me again.');
    }
    return new AppError('CONFLICT', 'That proposal was already handled.');
  }
}
