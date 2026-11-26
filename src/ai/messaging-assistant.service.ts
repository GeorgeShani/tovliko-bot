import type { AiService, AiRunContext } from '@/ai/ai.service.js';
import { buildInstructions, untrusted } from '@/ai/context-builder.js';
import { PROFILES } from '@/ai/profiles.js';
import {
  identityHintsSchema,
  messageDraftSchema,
  questionSuggestionsSchema,
  translationSchema,
} from '@/ai/schemas/index.js';
import type { AnonymousDirection } from '@/database/schema/index.js';
import type { Actor } from '@/modules/events/events.service.js';
import {
  MAX_MESSAGE_LENGTH,
  sanitize,
  type AnonymousMessagesService,
} from '@/modules/messaging/anonymous-messages.service.js';
import type { UsersService } from '@/modules/users/users.service.js';
import type { WishlistsService } from '@/modules/wishlists/wishlists.service.js';
import { AppError } from '@/shared/errors.js';

export type Language = 'en' | 'ka';
const LANGUAGE_NAME: Record<Language, string> = { en: 'English', ka: 'Georgian' };

/** Remove anything that could identify the writer or lure the reader somewhere. */
export function scrubDraft(text: string): string {
  return sanitize(text)
    .replace(/https?:\/\/\S+|t\.me\/\S+|www\.\S+/gi, '')
    .replace(/@[\p{L}\p{N}_]+/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .slice(0, MAX_MESSAGE_LENGTH);
}

const clipList = (items: string[], max: number, len: number) =>
  items
    .map((i) => sanitize(i).slice(0, len))
    .filter(Boolean)
    .slice(0, max);

/**
 * AI help for anonymous messages (PLAN.md §24): drafting, question ideas,
 * identity-hint checks and translation. It never sends anything: the user
 * always reviews and confirms. Only the user's own conversation is used as
 * context, and the recipient's interests only if they allowed AI.
 */
export class MessagingAssistantService {
  constructor(
    private readonly ai: AiService,
    private readonly anonymous: AnonymousMessagesService,
    private readonly wishlists: WishlistsService,
    private readonly users: UsersService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async draft(input: {
    actor: Actor;
    eventId: string;
    direction: AnonymousDirection;
    intent: string;
    locale: Language;
    /** A previous suggestion to vary from ("Another suggestion"). */
    avoid?: string;
  }): Promise<{ message: string; identityRisks: string[] }> {
    const context = await this.context(input);
    const out = await this.ai.object(this.ctx(input), {
      instructions: this.instructions(input.locale),
      messages: [
        {
          role: 'user',
          content: [
            `Write a message ${this.audience(input.direction)}.`,
            `What the writer wants: ${untrusted('intent', input.intent.slice(0, 500))}`,
            ...context,
            ...(input.avoid
              ? [`Make it different from: ${untrusted('previous-suggestion', input.avoid)}`]
              : []),
          ].join('\n\n'),
        },
      ],
      schema: messageDraftSchema,
      maxOutputTokens: PROFILES.MESSAGING.maxOutputTokens,
    });
    const message = scrubDraft(out.message);
    if (!message)
      throw new AppError('VALIDATION', "I couldn't write that one. Try describing it differently.");
    return { message, identityRisks: clipList(out.identityRisks, 5, 200) };
  }

  async suggestQuestions(input: {
    actor: Actor;
    eventId: string;
    direction: AnonymousDirection;
    locale: Language;
  }): Promise<string[]> {
    const context = await this.context(input);
    const out = await this.ai.object(this.ctx(input), {
      instructions: this.instructions(input.locale),
      messages: [
        {
          role: 'user',
          content: [
            `Suggest 3 short questions ${this.audience(input.direction)} that would help choose a great gift (or, if writing to one's own Secret Santa, friendly things to say). Avoid asking what is already known.`,
            ...context,
          ].join('\n\n'),
        },
      ],
      schema: questionSuggestionsSchema,
      maxOutputTokens: PROFILES.MESSAGING.maxOutputTokens,
    });
    const questions = clipList(out.questions.map(scrubDraft), 3, 200);
    if (questions.length === 0)
      throw new AppError('VALIDATION', "I couldn't come up with questions right now.");
    return questions;
  }

  /** Advisory only: what in this text might reveal the writer. */
  async checkHints(input: {
    actor: Actor;
    eventId: string;
    direction: AnonymousDirection;
    text: string;
    locale: Language;
  }): Promise<string[]> {
    await this.anonymous.resolve(input); // must be a party to this conversation
    const out = await this.ai.object(this.ctx(input), {
      instructions: this.instructions(input.locale),
      messages: [
        {
          role: 'user',
          content: `List anything in this anonymous message that could reveal who wrote it (style, specific shared memories, workplace details, nicknames). Return an empty list if nothing stands out.\n\n${untrusted('message', input.text.slice(0, 1000))}`,
        },
      ],
      schema: identityHintsSchema,
      maxOutputTokens: PROFILES.MESSAGING.maxOutputTokens,
    });
    return clipList(out.identityRisks, 5, 200);
  }

  /** Translation happens only when a user explicitly asks for it. */
  async translate(input: {
    actor: Actor;
    eventId: string;
    text: string;
    target: Language;
  }): Promise<string> {
    const out = await this.ai.object(this.ctx(input), {
      instructions: this.instructions(input.target),
      messages: [
        {
          role: 'user',
          content: `Translate this message into ${LANGUAGE_NAME[input.target]}. Keep the meaning and tone; translate only, do not answer it.\n\n${untrusted('message', input.text.slice(0, 1000))}`,
        },
      ],
      schema: translationSchema,
      maxOutputTokens: PROFILES.MESSAGING.maxOutputTokens,
    });
    const translation = sanitize(out.translation).slice(0, 1000);
    if (!translation) throw new AppError('VALIDATION', "I couldn't translate that.");
    return translation;
  }

  private ctx(input: { actor: Actor; eventId: string }): AiRunContext {
    return {
      userId: input.actor.userId,
      eventId: input.eventId,
      assistantType: 'MESSAGING',
      model: PROFILES.MESSAGING.model,
    };
  }

  private instructions(locale: Language): string {
    return buildInstructions({ profile: PROFILES.MESSAGING, locale, now: this.now() });
  }

  private audience(direction: AnonymousDirection): string {
    return direction === 'TO_RECIPIENT'
      ? 'from a Secret Santa to the person they are buying a gift for'
      : 'from a participant to their own (unknown) Secret Santa';
  }

  /**
   * Context limited to this user's own conversation: the last few messages and,
   * when writing to one's recipient, their interests — only if they allowed AI.
   */
  private async context(input: {
    actor: Actor;
    eventId: string;
    direction: AnonymousDirection;
  }): Promise<string[]> {
    const history = await this.anonymous.history({ ...input, limit: 6 });
    const lines: string[] = [];
    if (history.length > 0) {
      lines.push(
        `Recent messages in this conversation:\n${untrusted(
          'conversation',
          history.map((h) => `${h.fromMe ? 'Writer' : 'Other person'}: ${h.text}`).join('\n'),
        )}`,
      );
    }
    if (input.direction === 'TO_RECIPIENT') {
      const wishlist = await this.wishlists
        .getRecipientWishlist(input.eventId, input.actor.userId)
        .catch(() => null);
      if (wishlist && (await this.users.canShareWithAi(wishlist.ownerUserId))) {
        const known = [
          ...(wishlist.wishlist?.interests ?? []),
          ...wishlist.items.map((i) => i.title),
        ].slice(0, 15);
        if (known.length > 0)
          lines.push(`Already known about them: ${untrusted('known', known.join(', '))}`);
      }
    }
    return lines;
  }
}
