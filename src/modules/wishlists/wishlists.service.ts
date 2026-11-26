import { and, asc, count, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, DbTransaction } from '@/database/client.js';
import {
  assignments,
  events,
  participants,
  users,
  wishlistItems,
  wishlists,
  type ParticipantRow,
  type WishlistItemRow,
  type WishlistRow,
} from '@/database/schema/index.js';
import { enqueueNotifications } from '@/modules/notifications/outbox.js';
import { AppError } from '@/shared/errors.js';

export const MAX_WISHLIST_ITEMS = 30;
const NOTIFY_BUCKET_MS = 10 * 60_000;

const text = (max: number) => z.string().trim().max(max);

export const wishlistTextsSchema = z.object({
  preferences: text(500).nullish(),
  restrictions: text(500).nullish(),
  interests: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
});
export type WishlistTextsPatch = z.input<typeof wishlistTextsSchema>;

/** Only plain http(s) links without embedded credentials are accepted. */
export const productUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
      );
    } catch {
      return false;
    }
  }, 'Please send a link starting with http:// or https://');

export const wishlistItemSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(100, 'Title is too long (max 100)'),
  description: text(300).nullish(),
  productUrl: productUrlSchema.nullish(),
  estimatedPriceMinor: z.number().int().nonnegative().max(100_000_000).nullish(),
});
export type WishlistItemInput = z.input<typeof wishlistItemSchema>;

export interface WishlistView {
  ownerName: string;
  /** Internal: lets services check the owner's AI consent. Never pass this to a model. */
  ownerUserId: string;
  wishlist: WishlistRow | null;
  items: WishlistItemRow[];
}

function firstIssue(error: z.ZodError): AppError {
  return new AppError('VALIDATION', error.issues[0]?.message ?? 'Invalid input.');
}

/**
 * Wishlists are visible to their owner, and — once names are drawn — to the
 * owner's assigned giver only. No one else can read them.
 */
export class WishlistsService {
  constructor(
    private readonly db: Database,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async getMine(eventId: string, userId: string): Promise<WishlistView> {
    const participant = await this.requireParticipant(this.db, eventId, userId);
    const owner = await this.nameOf(participant.userId);
    return this.load(participant.id, owner, participant.userId);
  }

  /** The wishlist of the person this giver was assigned, after the draw. */
  async getRecipientWishlist(eventId: string, giverUserId: string): Promise<WishlistView> {
    const giver = await this.requireParticipant(this.db, eventId, giverUserId);
    const [row] = await this.db
      .select({ recipientId: assignments.recipientId })
      .from(assignments)
      .where(and(eq(assignments.eventId, eventId), eq(assignments.giverId, giver.id)));
    if (!row) throw new AppError('INVALID_STATE', "The names haven't been distributed yet.");
    const [recipient] = await this.db
      .select({ userId: participants.userId })
      .from(participants)
      .where(eq(participants.id, row.recipientId));
    return this.load(row.recipientId, await this.nameOf(recipient!.userId), recipient!.userId);
  }

  async updateTexts(input: {
    eventId: string;
    userId: string;
    patch: WishlistTextsPatch;
  }): Promise<void> {
    const parsed = wishlistTextsSchema.safeParse(input.patch);
    if (!parsed.success) throw firstIssue(parsed.error);
    await this.db.transaction(async (tx) => {
      const participant = await this.requireParticipant(tx, input.eventId, input.userId);
      const wishlist = await this.ensureWishlist(tx, participant.id);
      const { preferences, restrictions, interests } = parsed.data;
      await tx
        .update(wishlists)
        .set({
          ...(preferences !== undefined ? { preferences: preferences || null } : {}),
          ...(restrictions !== undefined ? { restrictions: restrictions || null } : {}),
          ...(interests !== undefined ? { interests } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(wishlists.id, wishlist.id));
      await this.notifyGiver(tx, participant);
    });
  }

  async addItem(input: {
    eventId: string;
    userId: string;
    item: WishlistItemInput;
  }): Promise<WishlistItemRow> {
    const parsed = wishlistItemSchema.safeParse(input.item);
    if (!parsed.success) throw firstIssue(parsed.error);
    return this.db.transaction(async (tx) => {
      const participant = await this.requireParticipant(tx, input.eventId, input.userId);
      const wishlist = await this.ensureWishlist(tx, participant.id);
      // Serialize concurrent adds so the cap cannot be exceeded.
      await tx
        .select({ id: wishlists.id })
        .from(wishlists)
        .where(eq(wishlists.id, wishlist.id))
        .for('update');
      const [existing] = await tx
        .select({ n: count() })
        .from(wishlistItems)
        .where(eq(wishlistItems.wishlistId, wishlist.id));
      if ((existing?.n ?? 0) >= MAX_WISHLIST_ITEMS) {
        throw new AppError('CONFLICT', `A wishlist can hold up to ${MAX_WISHLIST_ITEMS} items.`);
      }
      const { title, description, productUrl, estimatedPriceMinor } = parsed.data;
      const [item] = await tx
        .insert(wishlistItems)
        .values({
          wishlistId: wishlist.id,
          title,
          description: description || null,
          productUrl: productUrl ?? null,
          estimatedPriceMinor: estimatedPriceMinor ?? null,
        })
        .returning();
      await tx
        .update(wishlists)
        .set({ updatedAt: sql`now()` })
        .where(eq(wishlists.id, wishlist.id));
      await this.notifyGiver(tx, participant);
      return item!;
    });
  }

  /** Remove an item; only the wishlist's owner may do so. Returns the event id. */
  async removeItem(input: { itemId: string; userId: string }): Promise<string> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ participant: participants, wishlistId: wishlists.id })
        .from(wishlistItems)
        .innerJoin(wishlists, eq(wishlists.id, wishlistItems.wishlistId))
        .innerJoin(participants, eq(participants.id, wishlists.participantId))
        .where(eq(wishlistItems.id, input.itemId));
      if (!row || row.participant.userId !== input.userId || row.participant.status !== 'ACTIVE') {
        throw new AppError('NOT_FOUND', 'That item was not found.');
      }
      await tx.delete(wishlistItems).where(eq(wishlistItems.id, input.itemId));
      await tx
        .update(wishlists)
        .set({ updatedAt: sql`now()` })
        .where(eq(wishlists.id, row.wishlistId));
      await this.notifyGiver(tx, row.participant);
      return row.participant.eventId;
    });
  }

  /**
   * Tell the assigned giver (if the names are drawn) that the wishlist changed.
   * Debounced per recipient in 10-minute windows so edits do not spam.
   */
  private async notifyGiver(tx: DbTransaction, owner: ParticipantRow): Promise<void> {
    const [row] = await tx
      .select({ giverUserId: participants.userId })
      .from(assignments)
      .innerJoin(participants, eq(participants.id, assignments.giverId))
      .where(and(eq(assignments.eventId, owner.eventId), eq(assignments.recipientId, owner.id)));
    if (!row) return;
    const bucket = Math.floor(this.now().getTime() / NOTIFY_BUCKET_MS);
    await enqueueNotifications(tx, [
      {
        eventId: owner.eventId,
        userId: row.giverUserId,
        type: 'WISHLIST_UPDATED',
        idempotencyKey: `wishlist-updated:${owner.eventId}:${owner.id}:${bucket}`,
      },
    ]);
  }

  private async requireParticipant(
    executor: Database | DbTransaction,
    eventId: string,
    userId: string,
  ): Promise<ParticipantRow> {
    const [row] = await executor
      .select({ participant: participants, status: events.status })
      .from(participants)
      .innerJoin(events, eq(events.id, participants.eventId))
      .where(
        and(
          eq(participants.eventId, eventId),
          eq(participants.userId, userId),
          eq(participants.status, 'ACTIVE'),
        ),
      );
    if (!row) throw new AppError('FORBIDDEN', 'You are not participating in this event.');
    return row.participant;
  }

  private async ensureWishlist(tx: DbTransaction, participantId: string): Promise<WishlistRow> {
    await tx.insert(wishlists).values({ participantId }).onConflictDoNothing();
    const [row] = await tx
      .select()
      .from(wishlists)
      .where(eq(wishlists.participantId, participantId));
    return row!;
  }

  private async load(
    participantId: string,
    ownerName: string,
    ownerUserId: string,
  ): Promise<WishlistView> {
    const [wishlist] = await this.db
      .select()
      .from(wishlists)
      .where(eq(wishlists.participantId, participantId));
    const items = wishlist
      ? await this.db
          .select()
          .from(wishlistItems)
          .where(eq(wishlistItems.wishlistId, wishlist.id))
          .orderBy(asc(wishlistItems.createdAt))
      : [];
    return { ownerName, ownerUserId, wishlist: wishlist ?? null, items };
  }

  private async nameOf(userId: string): Promise<string> {
    const [row] = await this.db
      .select({ firstName: users.firstName })
      .from(users)
      .where(eq(users.id, userId));
    return row?.firstName ?? 'Someone';
  }
}
