import type { AiService } from '@/ai/ai.service.js';
import { buildInstructions, untrusted } from '@/ai/context-builder.js';
import type {
  PendingActionsService,
  PendingView,
} from '@/ai/pending-actions/pending-actions.service.js';
import { PROFILES } from '@/ai/profiles.js';
import { eventConfigExtractionSchema, type EventConfigExtraction } from '@/ai/schemas/index.js';
import { eventConfigSchema } from '@/modules/events/event-config.js';
import type { Actor, EventsService } from '@/modules/events/events.service.js';
import type { GroupsService } from '@/modules/groups/groups.service.js';
import { AppError } from '@/shared/errors.js';
import { formatBudget, parseMajorToMinor } from '@/shared/money.js';
import { endOfDayInZone, formatDate, isValidTimeZone, parseIsoDate } from '@/shared/time.js';

export type EventSetupResult =
  { kind: 'ready'; pending: PendingView } | { kind: 'needs-info'; questions: string[] };

/**
 * AI-assisted event setup (PLAN.md §10). The model only extracts a *draft*;
 * the application validates it, asks about anything missing or ambiguous, and
 * creates nothing until the organizer confirms the validated configuration.
 */
export class EventSetupService {
  constructor(
    private readonly ai: AiService,
    private readonly groups: GroupsService,
    private readonly events: EventsService,
    private readonly pending: PendingActionsService,
    private readonly isGroupAdmin: (chatId: number, telegramId: number) => Promise<boolean>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async propose(input: {
    actor: Actor;
    groupChatId: number;
    /** Everything the organizer has said so far (answers to follow-ups are appended). */
    text: string;
    locale: 'en' | 'ka';
  }): Promise<EventSetupResult> {
    const group = await this.groups.getByChatId(input.groupChatId);
    if (!group?.isActive) throw new AppError('NOT_FOUND', "I'm not active in that group.");
    if (!(await this.isGroupAdmin(input.groupChatId, input.actor.telegramId))) {
      throw new AppError('FORBIDDEN', 'Only group administrators can create events.');
    }
    if (await this.events.getActiveEventForGroup(group.id)) {
      throw new AppError('CONFLICT', 'This group already has an active event.');
    }
    const text = input.text.trim();
    this.ai.assertInputSize(text);

    const draft: EventConfigExtraction = await this.ai.object(
      {
        userId: input.actor.userId,
        assistantType: 'ORGANIZER',
        model: PROFILES.EVENT_SETUP.model,
      },
      {
        instructions: buildInstructions({
          profile: PROFILES.EVENT_SETUP,
          locale: input.locale,
          now: this.now(),
          scopeNotes: [
            `Group defaults (use only if the organizer did not state otherwise): currency ${group.defaultCurrency}, time zone ${group.timezone}.`,
          ],
        }),
        messages: [{ role: 'user', content: untrusted('organizer-description', text) }],
        schema: eventConfigExtractionSchema,
        maxOutputTokens: PROFILES.EVENT_SETUP.maxOutputTokens,
      },
    );

    const timezone =
      draft.timezone && isValidTimeZone(draft.timezone) ? draft.timezone : group.timezone;
    const deadline = draft.registrationDeadline
      ? parseIsoDate(draft.registrationDeadline)
      : undefined;
    const exchange = draft.exchangeDate ? parseIsoDate(draft.exchangeDate) : undefined;
    const min = draft.budgetMin != null ? parseMajorToMinor(String(draft.budgetMin)) : undefined;
    const max = draft.budgetMax != null ? parseMajorToMinor(String(draft.budgetMax)) : undefined;

    const questions: string[] = [];
    if (!draft.name?.trim()) questions.push('What should the event be called?');
    if (min === undefined || max === undefined)
      questions.push('What is the gift budget (minimum and maximum)?');
    if (!deadline) questions.push('When does registration close? (please include the year)');
    if (!exchange) questions.push('When is the gift exchange? (please include the year)');
    for (const a of draft.ambiguities) questions.push(a);
    if (questions.length > 0)
      return { kind: 'needs-info', questions: [...new Set(questions)].slice(0, 5) };

    const config = {
      name: draft.name!.trim(),
      description: draft.description?.trim() || null,
      currency: (draft.currency ?? group.defaultCurrency).toUpperCase(),
      budgetMinMinor: min!,
      budgetMaxMinor: max!,
      registrationDeadline: endOfDayInZone(deadline!, timezone),
      exchangeDate: endOfDayInZone(exchange!, timezone),
      timezone,
      maxParticipants:
        draft.maxParticipants && draft.maxParticipants > 0 ? draft.maxParticipants : null,
    };
    const parsed = eventConfigSchema({ requireFutureDeadlineAfter: this.now() }).safeParse(config);
    if (!parsed.success) {
      return {
        kind: 'needs-info',
        questions: [...new Set(parsed.error.issues.map((i) => i.message))],
      };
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
    const pending = await this.pending.create({
      actor: input.actor,
      type: 'EVENT_CREATE',
      payload: {
        groupChatId: input.groupChatId,
        config: {
          ...config,
          registrationDeadline: config.registrationDeadline.toISOString(),
          exchangeDate: config.exchangeDate.toISOString(),
        },
        preview,
      },
    });
    return { kind: 'ready', pending };
  }
}
