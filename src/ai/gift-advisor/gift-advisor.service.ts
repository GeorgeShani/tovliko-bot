import { and, desc, eq, gt } from 'drizzle-orm';
import type { AiService, AiRunContext } from '@/ai/ai.service.js';
import { AiError } from '@/ai/errors.js';
import { buildInstructions, untrusted } from '@/ai/context-builder.js';
import { normalizeUrl, validateRecommendations } from '@/ai/gift-advisor/validation.js';
import { PROFILES } from '@/ai/profiles.js';
import { researchRequest, withoutRepeats } from '@/ai/gift-advisor/research.js';
import { giftRecommendationModelSchema, type GiftRecommendation } from '@/ai/schemas/index.js';
import type { Database } from '@/database/client.js';
import { aiGiftRecommendations } from '@/database/schema/index.js';
import type { AssignmentsService } from '@/modules/assignments/assignments.service.js';
import type { UsersService } from '@/modules/users/users.service.js';
import type { WishlistsService } from '@/modules/wishlists/wishlists.service.js';
import { formatBudget, formatMinor } from '@/shared/money.js';

export type AdvisorMode = 'fresh' | 'more' | 'cheaper' | 'creative' | 'products';

export interface AdvisorResult {
  id: string;
  mode: AdvisorMode;
  currency: string;
  recommendations: GiftRecommendation[];
  /** Web pages the research looked at; empty unless "products" mode ran. */
  sources: { url: string; retrievedAt: string }[];
  /** False when the recipient opted out of AI, so only the budget was used. */
  usedRecipientData: boolean;
  /** Whether "find actual products" can work for this event (global + per-event switch). */
  webAvailable: boolean;
}

const CHEAPER_FACTOR = 0.7;
const MAX_EXTRA_INSTRUCTIONS = 300;

const MODE_HINTS: Record<AdvisorMode, string> = {
  fresh: 'Suggest the best-fitting gifts.',
  more: 'Suggest different gifts from any listed under "Previous suggestions".',
  cheaper: 'Suggest clearly cheaper alternatives, staying within the reduced maximum.',
  creative:
    'Suggest more original, memorable, or experience-style gifts that still fit the budget.',
  products: 'Use the web research findings to suggest specific, purchasable products.',
};

/**
 * The Gift Advisor (PLAN.md §21–22). It builds a minimal, anonymous context,
 * asks for structured output, then enforces the budget, currency and link rules
 * in code. It never sees names, usernames or Telegram ids.
 */
export class GiftAdvisorService {
  constructor(
    private readonly db: Database,
    private readonly ai: AiService,
    private readonly assignments: AssignmentsService,
    private readonly wishlists: WishlistsService,
    private readonly users: UsersService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async recommend(input: {
    userId: string;
    eventId: string;
    mode?: AdvisorMode;
    /** Free text from the giver. Untrusted, capped, and fenced in the prompt. */
    instructions?: string;
    /** Return a stored result younger than this instead of paying for a new one. */
    reuseWithinMs?: number;
    locale?: 'en' | 'ka';
    signal?: AbortSignal;
  }): Promise<AdvisorResult> {
    const mode = input.mode ?? 'fresh';
    // Throws for non-participants and before the draw: the advisor only helps real givers.
    const mine = await this.assignments.getMyRecipient(input.eventId, input.userId);
    const event = mine.event;

    if (input.reuseWithinMs && mode === 'fresh') {
      const cached = await this.latest(
        mine.assignmentId,
        input.userId,
        input.reuseWithinMs,
        this.webAllowed(event.aiWebSearchEnabled),
      );
      if (cached) return cached;
    }

    const budgetMax =
      mode === 'cheaper' ? Math.floor(event.budgetMaxMinor * CHEAPER_FACTOR) : event.budgetMaxMinor;
    const budgetMin = Math.min(event.budgetMinMinor, budgetMax);

    // Share the recipient's wishlist with the model only if they consented to AI.
    const wishlist = await this.wishlists
      .getRecipientWishlist(input.eventId, input.userId)
      .catch(() => null);
    const recipientData =
      wishlist && (await this.users.canShareWithAi(wishlist.ownerUserId)) ? wishlist : null;

    const previous = await this.previousTitles(mine.assignmentId, input.userId);
    const web = mode === 'products';
    const ctx: AiRunContext = {
      userId: input.userId,
      eventId: input.eventId,
      assistantType: 'GIFT_ADVISOR',
      model: 'giftAdvisor',
      webSearch: web,
    };

    const basePrompt = this.buildPrompt({
      mode,
      currency: event.currency,
      budgetMin,
      budgetMax,
      daysLeft: Math.max(
        0,
        Math.ceil((event.exchangeDate.getTime() - this.now().getTime()) / 86_400_000),
      ),
      recipientData,
      previous,
      extra: input.instructions?.slice(0, MAX_EXTRA_INSTRUCTIONS),
    });
    const instructions = buildInstructions({
      profile: PROFILES.GIFT_ADVISOR,
      locale: input.locale ?? 'en',
      now: this.now(),
    });

    // Optional research phase (web search is isolated from private wishlist text).
    let findings = '';
    let sources: string[] = [];
    if (web) {
      const request = researchRequest({
        currency: event.currency,
        budgetMin,
        budgetMax,
        interests: recipientData?.wishlist?.interests ?? [],
        locale: input.locale ?? 'en',
        avoidTitles: previous,
      });
      const research = await this.ai.text(ctx, {
        instructions: `${instructions}\n\n${request.instructions}`,
        messages: [{ role: 'user', content: request.query }],
        tools: this.ai.webSearchTools(),
        maxSteps: 4,
        ...(input.signal ? { abortSignal: input.signal } : {}),
      });
      findings = research.text;
      sources = research.sources;
    }
    const allowedUrls = new Set(
      sources.flatMap((u) => {
        const n = normalizeUrl(u);
        return n ? [n] : [];
      }),
    );

    const generate = (extraNote?: string) =>
      this.ai.object(
        { ...ctx, webSearch: false },
        {
          instructions,
          messages: [
            {
              role: 'user',
              content:
                basePrompt +
                (findings
                  ? `\n\nWeb research findings (retrieved just now):\n${untrusted('web-research', findings)}`
                  : '') +
                (extraNote ? `\n\n${extraNote}` : ''),
            },
          ],
          schema: giftRecommendationModelSchema,
          maxOutputTokens: PROFILES.GIFT_ADVISOR.maxOutputTokens,
          ...(input.signal ? { abortSignal: input.signal } : {}),
        },
      );
    const rules = { budgetMaxMinor: budgetMax, currency: event.currency, allowedUrls };

    let recommendations = validateRecommendations((await generate()).recommendations, rules);
    if (recommendations.length === 0) {
      // One corrective retry, then give up rather than show something that breaks the rules.
      recommendations = validateRecommendations(
        (
          await generate(
            `Your previous answer broke the rules. Every item must be priced in ${event.currency} minor units with a maximum of ${budgetMax} (that is ${formatMinor(budgetMax)} ${event.currency}).`,
          )
        ).recommendations,
        rules,
      );
    }
    if (recommendations.length === 0) throw new AiError('INVALID_OUTPUT');
    // "More ideas" should mean new ideas; keep the answer if everything was a repeat.
    const unseen = withoutRepeats(recommendations, previous);
    if (unseen.length > 0) recommendations = unseen;

    const retrievedAt = this.now().toISOString();
    const researchSources = sources.map((url) => ({ url, retrievedAt }));
    const [row] = await this.db
      .insert(aiGiftRecommendations)
      .values({
        assignmentId: mine.assignmentId,
        userId: input.userId,
        mode,
        recommendations,
        researchSources: researchSources.length > 0 ? researchSources : null,
        model: this.ai.config.models.giftAdvisor,
        expiresAt: new Date(
          this.now().getTime() + this.ai.config.conversationRetentionDays * 86_400_000,
        ),
      })
      .returning({ id: aiGiftRecommendations.id });

    return {
      id: row!.id,
      mode,
      currency: event.currency,
      recommendations,
      sources: researchSources,
      usedRecipientData: recipientData !== null,
      webAvailable: this.webAllowed(event.aiWebSearchEnabled),
    };
  }

  /** Recommendation history for one assignment, newest first (own history only). */
  async history(eventId: string, userId: string, limit = 5): Promise<AdvisorResult[]> {
    const mine = await this.assignments.getMyRecipient(eventId, userId);
    const rows = await this.db
      .select()
      .from(aiGiftRecommendations)
      .where(
        and(
          eq(aiGiftRecommendations.assignmentId, mine.assignmentId),
          eq(aiGiftRecommendations.userId, userId),
        ),
      )
      .orderBy(desc(aiGiftRecommendations.createdAt))
      .limit(limit);
    return rows.map((r) =>
      this.toResult(r, mine.event.currency, this.webAllowed(mine.event.aiWebSearchEnabled)),
    );
  }

  private async latest(
    assignmentId: string,
    userId: string,
    maxAgeMs: number,
    webAvailable: boolean,
  ): Promise<AdvisorResult | undefined> {
    const [row] = await this.db
      .select()
      .from(aiGiftRecommendations)
      .where(
        and(
          eq(aiGiftRecommendations.assignmentId, assignmentId),
          eq(aiGiftRecommendations.userId, userId),
          gt(aiGiftRecommendations.createdAt, new Date(this.now().getTime() - maxAgeMs)),
        ),
      )
      .orderBy(desc(aiGiftRecommendations.createdAt))
      .limit(1);
    if (!row) return undefined;
    const recs = row.recommendations as GiftRecommendation[];
    return this.toResult(row, recs[0]?.currency ?? '', webAvailable);
  }

  private toResult(
    row: typeof aiGiftRecommendations.$inferSelect,
    currency: string,
    webAvailable: boolean,
  ): AdvisorResult {
    return {
      id: row.id,
      mode: row.mode as AdvisorMode,
      currency,
      recommendations: row.recommendations as GiftRecommendation[],
      sources: row.researchSources ?? [],
      usedRecipientData: true,
      webAvailable,
    };
  }

  private webAllowed(eventFlag: boolean): boolean {
    return this.ai.webSearchAvailable && eventFlag;
  }

  private async previousTitles(assignmentId: string, userId: string): Promise<string[]> {
    const rows = await this.db
      .select({ recommendations: aiGiftRecommendations.recommendations })
      .from(aiGiftRecommendations)
      .where(
        and(
          eq(aiGiftRecommendations.assignmentId, assignmentId),
          eq(aiGiftRecommendations.userId, userId),
        ),
      )
      .orderBy(desc(aiGiftRecommendations.createdAt))
      .limit(3);
    return rows.flatMap((r) => (r.recommendations as GiftRecommendation[]).map((g) => g.title));
  }

  private buildPrompt(input: {
    mode: AdvisorMode;
    currency: string;
    budgetMin: number;
    budgetMax: number;
    daysLeft: number;
    recipientData: Awaited<ReturnType<WishlistsService['getRecipientWishlist']>> | null;
    previous: string[];
    extra: string | undefined;
  }): string {
    const { recipientData } = input;
    const profile: string[] = [];
    if (!recipientData) {
      profile.push(
        'No preference data is available (the recipient has not shared any). Suggest broadly appealing gifts.',
      );
    } else {
      const wl = recipientData.wishlist;
      if (wl?.interests.length)
        profile.push(`Interests: ${untrusted('interests', wl.interests.join(', '))}`);
      if (wl?.preferences) profile.push(`Preferences: ${untrusted('preferences', wl.preferences)}`);
      if (wl?.restrictions) {
        profile.push(
          `Restrictions (must be respected): ${untrusted('restrictions', wl.restrictions)}`,
        );
      }
      if (recipientData.items.length > 0) {
        const items = recipientData.items
          .slice(0, 15)
          .map((i) => `- ${i.title}${i.description ? ` (${i.description})` : ''}`)
          .join('\n');
        profile.push(`Wishlist items:\n${untrusted('wishlist-items', items)}`);
      }
      if (profile.length === 0) profile.push('The recipient has not filled in a wishlist yet.');
    }

    return [
      'Recommend gifts for a Secret Santa recipient.',
      '',
      'Recipient profile (anonymous):',
      ...profile,
      '',
      `Budget: ${formatBudget(input.budgetMin, input.budgetMax, input.currency)}. The strict maximum is ${input.budgetMax} minor units of ${input.currency} (1 ${input.currency} = 100 minor units). All prices you return must be in minor units and in ${input.currency}.`,
      `The gift exchange is in ${input.daysLeft} days.`,
      ...(input.previous.length > 0
        ? ['', 'Previous suggestions:', untrusted('previous', input.previous.join('\n'))]
        : []),
      ...(input.extra
        ? ['', 'Extra wishes from the gift giver:', untrusted('giver-instructions', input.extra)]
        : []),
      '',
      MODE_HINTS[input.mode],
      'Return 3 to 5 recommendations.',
    ].join('\n');
  }
}
