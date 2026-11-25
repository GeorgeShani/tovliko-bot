import { z } from 'zod';
import { isValidTimeZone } from '@/shared/time.js';

export interface EventConfigOptions {
  /** When set, the registration deadline must be after this instant. */
  requireFutureDeadlineAfter?: Date;
}

/** Validated configuration of an event (PLAN.md §10, traditional setup). */
export function eventConfigSchema(options: EventConfigOptions = {}) {
  return z
    .object({
      name: z.string().trim().min(1, 'Name is required').max(80, 'Name is too long (max 80)'),
      description: z.string().trim().max(500, 'Description is too long (max 500)').nullish(),
      currency: z.string().regex(/^[A-Z]{3}$/, 'Currency must be a 3-letter code like GEL'),
      budgetMinMinor: z.number().int().nonnegative(),
      budgetMaxMinor: z.number().int().nonnegative(),
      registrationDeadline: z.date(),
      exchangeDate: z.date(),
      timezone: z.string().refine(isValidTimeZone, 'Unknown time zone'),
      minParticipants: z.number().int().min(3, 'At least 3 participants are required').default(3),
      maxParticipants: z.number().int().positive().nullish(),
    })
    .superRefine((cfg, ctx) => {
      if (cfg.budgetMinMinor > cfg.budgetMaxMinor) {
        ctx.addIssue({
          code: 'custom',
          path: ['budgetMaxMinor'],
          message: 'Maximum budget must not be below the minimum',
        });
      }
      if (cfg.registrationDeadline >= cfg.exchangeDate) {
        ctx.addIssue({
          code: 'custom',
          path: ['exchangeDate'],
          message: 'The gift exchange must be after the registration deadline',
        });
      }
      if (
        options.requireFutureDeadlineAfter &&
        cfg.registrationDeadline <= options.requireFutureDeadlineAfter
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['registrationDeadline'],
          message: 'The registration deadline must be in the future',
        });
      }
      if (cfg.maxParticipants != null && cfg.maxParticipants < cfg.minParticipants) {
        ctx.addIssue({
          code: 'custom',
          path: ['maxParticipants'],
          message: 'Participant limit is below the minimum number of participants',
        });
      }
    });
}

export type EventConfig = z.infer<ReturnType<typeof eventConfigSchema>>;
