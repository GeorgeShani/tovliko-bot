import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { safe, type AiScope, type ToolDeps } from '@/ai/tools/types.js';
import { AppError } from '@/shared/errors.js';
import { formatBudget } from '@/shared/money.js';
import { formatDate } from '@/shared/time.js';

const none = z.object({});

export const SECRET_SANTA_RULES = [
  'Everyone who joins is secretly assigned one person to give a gift to.',
  'The names are drawn by the bot; nobody, not even the organizer, can see who has whom.',
  'Each person receives exactly one gift and gives exactly one gift.',
  'Keep to the gift budget, and keep your Secret Santa a secret until the gift exchange!',
].join(' ');

/**
 * Group-safe tools (PLAN.md §26). They take no parameters, only describe the
 * group's own active event, and never return wishlists, assignments, gift
 * status or anything private.
 */
export function publicTools(deps: ToolDeps, scope: AiScope): ToolSet {
  const event = async () => {
    if (!scope.eventId) throw new AppError('NOT_FOUND', 'This group has no active event yet.');
    const e = await deps.events.getEvent(scope.eventId);
    if (!e) throw new AppError('NOT_FOUND', 'This group has no active event yet.');
    return e;
  };

  return {
    getPublicEventDetails: tool({
      description:
        "Public information about this group's Secret Santa (name, budget, dates, status).",
      inputSchema: none,
      execute: safe(async () => {
        const e = await event();
        return {
          name: e.name,
          description: e.description,
          status: e.status,
          budget: formatBudget(e.budgetMinMinor, e.budgetMaxMinor, e.currency),
          registrationDeadline: formatDate(e.registrationDeadline, e.timezone),
          giftExchangeDate: formatDate(e.exchangeDate, e.timezone),
        };
      }),
    }),
    getPublicParticipantCount: tool({
      description: "How many people joined this group's Secret Santa.",
      inputSchema: none,
      execute: safe(async () => {
        const e = await event();
        return {
          participants: await deps.participants.countActiveParticipants(e.id),
          limit: e.maxParticipants,
        };
      }),
    }),
    getPublicRegistrationStatus: tool({
      description: 'Whether registration is open and when it closes.',
      inputSchema: none,
      execute: safe(async () => {
        const e = await event();
        return {
          registrationOpen: e.status === 'REGISTRATION_OPEN' && e.registrationDeadline > deps.now(),
          registrationDeadline: formatDate(e.registrationDeadline, e.timezone),
        };
      }),
    }),
    getPublicExchangeDate: tool({
      description: 'When the gift exchange takes place.',
      inputSchema: none,
      execute: safe(async () => {
        const e = await event();
        return { giftExchangeDate: formatDate(e.exchangeDate, e.timezone) };
      }),
    }),
    explainSecretSantaRules: tool({
      description: 'Explain how this Secret Santa works.',
      inputSchema: none,
      execute: async () => ({ rules: SECRET_SANTA_RULES }),
    }),
  };
}
