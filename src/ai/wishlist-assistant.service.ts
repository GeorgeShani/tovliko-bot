import type { AiService } from '@/ai/ai.service.js';
import { buildInstructions, untrusted } from '@/ai/context-builder.js';
import type {
  PendingActionsService,
  PendingView,
} from '@/ai/pending-actions/pending-actions.service.js';
import { PROFILES } from '@/ai/profiles.js';
import { wishlistExtractionSchema, type WishlistExtraction } from '@/ai/schemas/index.js';
import { wishlistPreview } from '@/ai/tools/participant.js';
import type { Actor } from '@/modules/events/events.service.js';
import type { ParticipantsService } from '@/modules/participants/participants.service.js';
import { AppError } from '@/shared/errors.js';

export interface WishlistProposal {
  pending: PendingView;
  missingInformation: string[];
}

const dedupe = (list: string[], max: number, maxLen: number) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const v = raw.trim().replace(/\s+/g, ' ').slice(0, maxLen);
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      out.push(v);
    }
    if (out.length === max) break;
  }
  return out;
};

/** Turn a free-text description into a *proposal*; the wishlist only changes on confirmation. */
export class WishlistAssistantService {
  constructor(
    private readonly ai: AiService,
    private readonly participants: ParticipantsService,
    private readonly pending: PendingActionsService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async propose(input: {
    actor: Actor;
    eventId: string;
    text: string;
    locale: 'en' | 'ka';
  }): Promise<WishlistProposal> {
    if (!(await this.participants.getActive(input.eventId, input.actor.userId))) {
      throw new AppError('FORBIDDEN', 'You are not participating in this event.');
    }
    const text = input.text.trim();
    this.ai.assertInputSize(text);

    const extraction: WishlistExtraction = await this.ai.object(
      {
        userId: input.actor.userId,
        eventId: input.eventId,
        assistantType: 'WISHLIST',
        model: PROFILES.WISHLIST.model,
      },
      {
        instructions: buildInstructions({
          profile: PROFILES.WISHLIST,
          locale: input.locale,
          now: this.now(),
        }),
        messages: [{ role: 'user', content: untrusted('wishlist-description', text) }],
        schema: wishlistExtractionSchema,
        maxOutputTokens: PROFILES.WISHLIST.maxOutputTokens,
      },
    );

    const interests = dedupe(extraction.interests, 10, 40);
    const items = dedupe(extraction.preferredGifts, 10, 100);
    const restrictions = dedupe(extraction.restrictions, 10, 60).join('; ').slice(0, 500) || null;
    const preview = wishlistPreview({ restrictions, interests, items });
    if (!preview) {
      throw new AppError(
        'VALIDATION',
        "I couldn't find anything to add. Try describing what you like.",
      );
    }

    const pending = await this.pending.create({
      actor: input.actor,
      type: 'WISHLIST_UPDATE',
      eventId: input.eventId,
      payload: {
        eventId: input.eventId,
        appendRestrictions: restrictions,
        addInterests: interests,
        addItems: items.map((title) => ({ title })),
        preview,
      },
    });
    return {
      pending,
      missingInformation: dedupe(extraction.missingInformation, 5, 80),
    };
  }
}
