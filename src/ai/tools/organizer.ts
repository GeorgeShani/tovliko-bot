import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { safe, type AiScope, type ToolDeps } from '@/ai/tools/types.js';
import type { EventRow } from '@/database/schema/index.js';
import { eventConfigSchema } from '@/modules/events/event-config.js';
import type { Actor, EventSettingsPatch } from '@/modules/events/events.service.js';
import { AppError } from '@/shared/errors.js';
import { formatBudget, formatMinor, parseMajorToMinor } from '@/shared/money.js';
import { endOfDayInZone, formatDate, isValidTimeZone, parseIsoDate } from '@/shared/time.js';

const eventIdInput = z.object({
  eventId: z
    .string()
    .nullable()
    .describe('Event id. Use null unless the user organizes several events and named one.'),
});

const HOUR_MS = 3_600_000;

/**
 * Resolve the event and verify the *authenticated user organizes it*. The
 * model's `eventId` is only a request; `assertOrganizer` is the authorization.
 */
export async function resolveOrganizerEvent(
  deps: ToolDeps,
  scope: AiScope,
  requested: string | null | undefined,
): Promise<EventRow> {
  const actor: Actor = { userId: scope.userId, telegramId: scope.telegramId };
  let id = requested ?? scope.eventId ?? null;
  if (id !== null && !z.string().uuid().safeParse(id).success) {
    throw new AppError('VALIDATION', 'That is not a valid event id.');
  }
  if (id === null) {
    const organized = await deps.events.listOrganizedActive(scope.userId);
    if (organized.length === 1) id = organized[0]!.id;
    else if (organized.length === 0)
      throw new AppError('FORBIDDEN', "You don't organize a running event.");
    else {
      throw new AppError(
        'VALIDATION',
        `Which event? ${organized.map((e) => `"${e.name}" (${e.id})`).join(', ')}`,
      );
    }
  }
  return deps.events.assertOrganizer(id, actor);
}

/** Organizer tools: aggregate information and *proposals* only (PLAN.md §25–26). */
export function organizerTools(deps: ToolDeps, scope: AiScope): ToolSet {
  const actor: Actor = { userId: scope.userId, telegramId: scope.telegramId };
  const propose = async (input: Parameters<typeof deps.pending.create>[0]): Promise<void> => {
    const pending = await deps.pending.create(input);
    scope.pendingActionIds.push(pending.id);
  };

  return {
    getOrganizerEventDetails: tool({
      description: 'Full settings of an event the user organizes.',
      inputSchema: eventIdInput,
      execute: safe(async ({ eventId }) => {
        const e = await resolveOrganizerEvent(deps, scope, eventId);
        return {
          eventId: e.id,
          name: e.name,
          description: e.description,
          status: e.status,
          budget: formatBudget(e.budgetMinMinor, e.budgetMaxMinor, e.currency),
          registrationDeadline: formatDate(e.registrationDeadline, e.timezone),
          giftExchangeDate: formatDate(e.exchangeDate, e.timezone),
          timezone: e.timezone,
          participantLimit: e.maxParticipants,
          minimumParticipants: e.minParticipants,
        };
      }),
    }),

    getParticipantCount: tool({
      description: 'How many people joined an event the user organizes.',
      inputSchema: eventIdInput,
      execute: safe(async ({ eventId }) => {
        const e = await resolveOrganizerEvent(deps, scope, eventId);
        return {
          participants: await deps.participants.countActiveParticipants(e.id),
          limit: e.maxParticipants,
          minimumToDraw: Math.max(3, e.minParticipants),
        };
      }),
    }),

    getRegistrationStatus: tool({
      description: 'Whether registration is open and when it closes.',
      inputSchema: eventIdInput,
      execute: safe(async ({ eventId }) => {
        const e = await resolveOrganizerEvent(deps, scope, eventId);
        const msLeft = e.registrationDeadline.getTime() - deps.now().getTime();
        return {
          status: e.status,
          registrationDeadline: formatDate(e.registrationDeadline, e.timezone),
          hoursUntilDeadline: msLeft > 0 ? Math.floor(msLeft / HOUR_MS) : 0,
          deadlinePassed: msLeft <= 0,
        };
      }),
    }),

    getAggregateGiftProgress: tool({
      description:
        'Counts of gifts purchased / delivered / received. Aggregate only: it never says who has whom.',
      inputSchema: eventIdInput,
      execute: safe(async ({ eventId }) => {
        const e = await resolveOrganizerEvent(deps, scope, eventId);
        if (e.status !== 'DRAW_COMPLETED')
          return { available: false, reason: "The names haven't been drawn yet." };
        return { available: true, ...(await deps.assignments.giftProgress(e.id)) };
      }),
    }),

    getPrivateChatReadiness: tool({
      description:
        'How many participants have connected their private chat with the bot (counts only).',
      inputSchema: eventIdInput,
      execute: safe(async ({ eventId }) => {
        const e = await resolveOrganizerEvent(deps, scope, eventId);
        return deps.participants.stats(e.id);
      }),
    }),

    prepareEventSettingsUpdate: tool({
      description:
        "Propose changing event settings (name, budget, dates, participant limit). Needs the organizer's confirmation. Use null for anything that should stay the same. Dates are YYYY-MM-DD; budgets are plain numbers in major units.",
      inputSchema: z.object({
        eventId: z.string().nullable(),
        name: z.string().nullable(),
        description: z.string().nullable(),
        minBudget: z.number().nullable(),
        maxBudget: z.number().nullable(),
        registrationDeadline: z.string().nullable(),
        giftExchangeDate: z.string().nullable(),
        participantLimit: z.number().int().nullable(),
        removeParticipantLimit: z.boolean().nullable(),
      }),
      execute: safe(async (input) => {
        const event = await resolveOrganizerEvent(deps, scope, input.eventId);
        const money = (n: number | null) => {
          if (n === null) return undefined;
          const minor = parseMajorToMinor(String(n));
          if (minor === undefined)
            throw new AppError('VALIDATION', `"${n}" is not a valid amount.`);
          return minor;
        };
        const day = (text: string | null) => {
          if (text === null) return undefined;
          const parsed = parseIsoDate(text);
          if (!parsed)
            throw new AppError('VALIDATION', `"${text}" is not a valid date (use YYYY-MM-DD).`);
          return endOfDayInZone(parsed, event.timezone);
        };
        const patch: EventSettingsPatch = {
          ...(input.name !== null ? { name: input.name } : {}),
          ...(input.description !== null ? { description: input.description } : {}),
          ...(input.minBudget !== null ? { budgetMinMinor: money(input.minBudget)! } : {}),
          ...(input.maxBudget !== null ? { budgetMaxMinor: money(input.maxBudget)! } : {}),
          ...(input.registrationDeadline !== null
            ? { registrationDeadline: day(input.registrationDeadline)! }
            : {}),
          ...(input.giftExchangeDate !== null
            ? { exchangeDate: day(input.giftExchangeDate)! }
            : {}),
          ...(input.removeParticipantLimit ? { maxParticipants: null } : {}),
          ...(!input.removeParticipantLimit && input.participantLimit !== null
            ? { maxParticipants: input.participantLimit }
            : {}),
        };
        if (Object.keys(patch).length === 0)
          throw new AppError('VALIDATION', 'There is nothing to change.');

        // Validate for real (but do not apply) so the user is never shown an impossible change.
        const { config } = await deps.events.previewSettings({ actor, eventId: event.id, patch });
        const preview = settingsDiff(event, config);

        await propose({
          actor,
          type: 'EVENT_SETTINGS_UPDATE',
          eventId: event.id,
          expectedEventVersion: event.version,
          payload: {
            eventId: event.id,
            patch: {
              ...patch,
              registrationDeadline: patch.registrationDeadline?.toISOString(),
              exchangeDate: patch.exchangeDate?.toISOString(),
            },
            preview,
          },
        });
        return { proposed: true, preview, note: 'The organizer must confirm with the button.' };
      }),
    }),

    prepareRegistrationClosure: tool({
      description: "Propose closing registration now. Needs the organizer's confirmation.",
      inputSchema: eventIdInput,
      execute: safe(async ({ eventId }) => {
        const event = await resolveOrganizerEvent(deps, scope, eventId);
        if (event.status !== 'REGISTRATION_OPEN') {
          throw new AppError('INVALID_STATE', 'Registration is not open.');
        }
        const preview = `Close registration for "${event.name}" now. Nobody new can join afterwards.`;
        await propose({
          actor,
          type: 'REGISTRATION_CLOSE',
          eventId: event.id,
          expectedEventVersion: event.version,
          payload: { eventId: event.id, preview },
        });
        return { proposed: true, preview, note: 'The organizer must confirm with the button.' };
      }),
    }),

    prepareAnnouncement: tool({
      description:
        "Propose posting an announcement in the event's group. Needs the organizer's confirmation.",
      inputSchema: z.object({ eventId: z.string().nullable(), text: z.string() }),
      execute: safe(async ({ eventId, text }) => {
        const event = await resolveOrganizerEvent(deps, scope, eventId);
        const clean = text.trim().slice(0, 800);
        if (!clean) throw new AppError('VALIDATION', 'The announcement is empty.');
        const preview = `Post this in the group:\n"${clean}"`;
        await propose({
          actor,
          type: 'ANNOUNCEMENT',
          eventId: event.id,
          payload: { eventId: event.id, text: clean, preview },
        });
        return { proposed: true, preview, note: 'The organizer must confirm with the button.' };
      }),
    }),
  };
}

/** Group-admin-only: propose a brand-new event for the current group. */
export function eventCreationTools(deps: ToolDeps, scope: AiScope): ToolSet {
  const actor: Actor = { userId: scope.userId, telegramId: scope.telegramId };
  return {
    prepareEventCreation: tool({
      description:
        'Propose creating a Secret Santa event in this group. Ask the user first if the year, a date or the budget is unclear. Dates are YYYY-MM-DD, budgets are plain numbers.',
      inputSchema: z.object({
        name: z.string(),
        description: z.string().nullable(),
        currency: z.string().nullable().describe('3-letter code; null for the group default'),
        minBudget: z.number(),
        maxBudget: z.number(),
        registrationDeadline: z.string(),
        giftExchangeDate: z.string(),
        timezone: z.string().nullable().describe('IANA zone; null for the group default'),
        participantLimit: z.number().int().nullable(),
      }),
      execute: safe(async (input) => {
        if (!scope.isGroupAdmin)
          throw new AppError('FORBIDDEN', 'Only group administrators can create events.');
        const group = await deps.groups.getByChatId(scope.chatId);
        if (!group?.isActive) throw new AppError('NOT_FOUND', "I'm not active in this group.");
        if (await deps.events.getActiveEventForGroup(group.id)) {
          throw new AppError('CONFLICT', 'This group already has an active event.');
        }
        const timezone = input.timezone ?? group.timezone;
        if (!isValidTimeZone(timezone))
          throw new AppError('VALIDATION', `Unknown time zone "${timezone}".`);
        const deadline = parseIsoDate(input.registrationDeadline);
        const exchange = parseIsoDate(input.giftExchangeDate);
        if (!deadline || !exchange) throw new AppError('VALIDATION', 'Dates must be YYYY-MM-DD.');
        const min = parseMajorToMinor(String(input.minBudget));
        const max = parseMajorToMinor(String(input.maxBudget));
        if (min === undefined || max === undefined)
          throw new AppError('VALIDATION', 'Invalid budget.');

        const config = {
          name: input.name,
          description: input.description,
          currency: (input.currency ?? group.defaultCurrency).toUpperCase(),
          budgetMinMinor: min,
          budgetMaxMinor: max,
          registrationDeadline: endOfDayInZone(deadline, timezone),
          exchangeDate: endOfDayInZone(exchange, timezone),
          timezone,
          maxParticipants: input.participantLimit,
        };
        const parsed = eventConfigSchema({ requireFutureDeadlineAfter: deps.now() }).safeParse(
          config,
        );
        if (!parsed.success) {
          throw new AppError('VALIDATION', parsed.error.issues.map((i) => i.message).join('; '));
        }
        const c = parsed.data;
        const preview = [
          `Create "${c.name}"`,
          `Budget: ${formatBudget(c.budgetMinMinor, c.budgetMaxMinor, c.currency)}`,
          `Registration closes: ${formatDate(c.registrationDeadline, c.timezone)}`,
          `Gift exchange: ${formatDate(c.exchangeDate, c.timezone)}`,
          `Time zone: ${c.timezone}`,
          `Participant limit: ${c.maxParticipants ?? 'none'}`,
        ].join('\n');
        const pending = await deps.pending.create({
          actor,
          type: 'EVENT_CREATE',
          payload: {
            groupChatId: scope.chatId,
            config: {
              ...config,
              registrationDeadline: config.registrationDeadline.toISOString(),
              exchangeDate: config.exchangeDate.toISOString(),
            },
            preview,
          },
        });
        scope.pendingActionIds.push(pending.id);
        return { proposed: true, preview, note: 'The administrator must confirm with the button.' };
      }),
    }),
  };
}

/** Human-readable "old → new" lines for the fields that actually change. */
export function settingsDiff(
  event: EventRow,
  next: {
    name: string;
    description?: string | null | undefined;
    budgetMinMinor: number;
    budgetMaxMinor: number;
    currency: string;
    registrationDeadline: Date;
    exchangeDate: Date;
    maxParticipants?: number | null | undefined;
  },
): string {
  const lines: string[] = [];
  if (next.name !== event.name) lines.push(`Name: ${event.name} → ${next.name}`);
  if ((next.description ?? null) !== (event.description ?? null)) lines.push('Description changes');
  if (next.budgetMinMinor !== event.budgetMinMinor) {
    lines.push(
      `Minimum budget: ${formatMinor(event.budgetMinMinor)} → ${formatMinor(next.budgetMinMinor)} ${event.currency}`,
    );
  }
  if (next.budgetMaxMinor !== event.budgetMaxMinor) {
    lines.push(
      `Maximum budget: ${formatMinor(event.budgetMaxMinor)} → ${formatMinor(next.budgetMaxMinor)} ${event.currency}`,
    );
  }
  if (next.registrationDeadline.getTime() !== event.registrationDeadline.getTime()) {
    lines.push(
      `Registration closes: ${formatDate(event.registrationDeadline, event.timezone)} → ${formatDate(next.registrationDeadline, event.timezone)}`,
    );
  }
  if (next.exchangeDate.getTime() !== event.exchangeDate.getTime()) {
    lines.push(
      `Gift exchange: ${formatDate(event.exchangeDate, event.timezone)} → ${formatDate(next.exchangeDate, event.timezone)}`,
    );
  }
  if ((next.maxParticipants ?? null) !== (event.maxParticipants ?? null)) {
    lines.push(
      `Participant limit: ${event.maxParticipants ?? 'none'} → ${next.maxParticipants ?? 'none'}`,
    );
  }
  return lines.length ? `Change "${event.name}":\n${lines.join('\n')}` : 'No changes.';
}
