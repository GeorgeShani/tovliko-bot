import { z } from 'zod';
import type { AiActionType } from '@/database/schema/index.js';

/**
 * Validated payloads for every action AI may propose (PLAN.md §27). `preview`
 * is produced by deterministic code, not by the model, so the confirmation
 * card shows exactly what will execute.
 */
const uuid = z.string().uuid();
const isoDate = z.string().datetime();

export const wishlistItemPayload = z.object({
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().max(300).nullish(),
  productUrl: z.string().trim().max(500).nullish(),
  estimatedPriceMinor: z.number().int().nonnegative().max(100_000_000).nullish(),
});

export const payloadSchemas = {
  WISHLIST_UPDATE: z.object({
    eventId: uuid,
    appendPreferences: z.string().trim().max(500).nullish(),
    appendRestrictions: z.string().trim().max(500).nullish(),
    addInterests: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
    addItems: z.array(wishlistItemPayload).max(10).default([]),
    preview: z.string(),
  }),
  GIFT_STATUS_UPDATE: z.object({
    eventId: uuid,
    status: z.enum(['NOT_PURCHASED', 'PURCHASED', 'DELIVERED', 'RECEIVED']),
    preview: z.string(),
  }),
  EVENT_CREATE: z.object({
    groupChatId: z.number().int(),
    config: z.object({
      name: z.string(),
      description: z.string().nullish(),
      currency: z.string(),
      budgetMinMinor: z.number().int(),
      budgetMaxMinor: z.number().int(),
      registrationDeadline: isoDate,
      exchangeDate: isoDate,
      timezone: z.string(),
      maxParticipants: z.number().int().nullish(),
    }),
    preview: z.string(),
  }),
  EVENT_SETTINGS_UPDATE: z.object({
    eventId: uuid,
    patch: z.object({
      name: z.string().optional(),
      description: z.string().nullish(),
      currency: z.string().optional(),
      budgetMinMinor: z.number().int().optional(),
      budgetMaxMinor: z.number().int().optional(),
      registrationDeadline: isoDate.optional(),
      exchangeDate: isoDate.optional(),
      maxParticipants: z.number().int().nullish(),
    }),
    preview: z.string(),
  }),
  REGISTRATION_CLOSE: z.object({ eventId: uuid, preview: z.string() }),
  ANNOUNCEMENT: z.object({
    eventId: uuid,
    text: z.string().trim().min(1).max(800),
    preview: z.string(),
  }),
} satisfies Record<AiActionType, z.ZodType>;

export type PayloadOf<T extends AiActionType> = z.infer<(typeof payloadSchemas)[T]>;
export type PayloadInput<T extends AiActionType> = z.input<(typeof payloadSchemas)[T]>;
