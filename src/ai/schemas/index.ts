import { z } from 'zod';

/*
 * Model-facing schemas use `.nullable()` instead of `.optional()` and avoid
 * min/max/format keywords: OpenAI structured outputs require every field to be
 * present and support a limited JSON-schema subset. Real validation happens in
 * code after parsing (see gift-advisor/validation.ts and the services).
 */

export const giftRecommendationModelSchema = z.object({
  recommendations: z.array(
    z.object({
      title: z.string(),
      description: z.string(),
      reason: z.string(),
      estimatedPriceMinMinor: z.number().int(),
      estimatedPriceMaxMinor: z.number().int(),
      currency: z.string(),
      category: z.string(),
      confidence: z.enum(['low', 'medium', 'high']),
      productUrl: z.string().nullable(),
    }),
  ),
});
export type RawGiftRecommendations = z.infer<typeof giftRecommendationModelSchema>;

/** A recommendation after validation (PLAN.md §21). */
export interface GiftRecommendation {
  title: string;
  description: string;
  reason: string;
  estimatedPriceMinMinor: number;
  estimatedPriceMaxMinor: number;
  currency: string;
  category: string;
  confidence: 'low' | 'medium' | 'high';
  productUrl: string | null;
}

export const wishlistExtractionSchema = z.object({
  interests: z.array(z.string()),
  preferredGifts: z.array(z.string()),
  restrictions: z.array(z.string()),
  missingInformation: z.array(z.string()),
});
export type WishlistExtraction = z.infer<typeof wishlistExtractionSchema>;

export const eventConfigExtractionSchema = z.object({
  name: z.string().nullable(),
  description: z.string().nullable(),
  currency: z.string().nullable(),
  budgetMin: z.number().nullable(),
  budgetMax: z.number().nullable(),
  registrationDeadline: z.string().nullable(),
  exchangeDate: z.string().nullable(),
  timezone: z.string().nullable(),
  maxParticipants: z.number().int().nullable(),
  missingFields: z.array(z.string()),
  ambiguities: z.array(z.string()),
});
export type EventConfigExtraction = z.infer<typeof eventConfigExtractionSchema>;

export const messageDraftSchema = z.object({
  message: z.string(),
  identityRisks: z.array(z.string()),
});
export const questionSuggestionsSchema = z.object({ questions: z.array(z.string()) });
export const identityHintsSchema = z.object({ identityRisks: z.array(z.string()) });
export const translationSchema = z.object({ translation: z.string() });
