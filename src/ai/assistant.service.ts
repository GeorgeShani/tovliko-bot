import type { AiService, AiRunContext } from '@/ai/ai.service.js';
import { buildInstructions, buildMessages } from '@/ai/context-builder.js';
import type { AiConversationService } from '@/ai/memory/conversation.service.js';
import { PROFILES, type ProfileId } from '@/ai/profiles.js';
import { selectTools } from '@/ai/tools/registry.js';
import { routeModel } from '@/ai/routing.js';
import type { AiScope, ToolDeps } from '@/ai/tools/types.js';
import { translateError } from '@/i18n/index.js';
import type { Logger } from '@/shared/logger.js';

export interface AssistantTurn {
  text: string;
  profile: ProfileId;
  /** Proposals created this turn; the bot shows a Confirm/Cancel card for each. */
  pendingActionIds: string[];
}

const PENDING_FALLBACK =
  "I've prepared a proposal. Please check it below and confirm if it looks right. ☃️";

/**
 * One conversational turn (PLAN.md §20, §28): authorize scope → pick profile
 * and tools → load bounded, user-scoped history → run the model with a step
 * limit → persist only plain text. Group turns are stateless.
 */
export class AssistantService {
  constructor(
    private readonly ai: AiService,
    private readonly conversations: AiConversationService,
    private readonly toolDeps: ToolDeps,
    private readonly botUsername: () => string,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async chat(input: {
    scope: AiScope;
    text: string;
    onText?: (delta: string) => void | Promise<void>;
    abortSignal?: AbortSignal;
  }): Promise<AssistantTurn> {
    const { scope } = input;
    const text = input.text.trim();
    this.ai.assertInputSize(text);

    const { profile: profileId, tools } = await selectTools(scope, this.toolDeps);
    const profile = PROFILES[profileId];

    const persist = scope.chatKind === 'private';
    const conversation = persist
      ? await this.conversations.getOrCreate({
          userId: scope.userId,
          eventId: scope.eventId ?? null,
          chatId: scope.chatId,
          threadId: scope.threadId ?? null,
          assistantType: 'GENERAL',
        })
      : null;
    const history = conversation ? await this.conversations.history(conversation.id) : [];
    const summary = conversation ? await this.conversations.summary(conversation.id) : null;

    const instructions = buildInstructions({
      profile,
      locale: scope.locale,
      now: this.now(),
      botUsername: this.botUsername(),
      summary,
      scopeNotes: [
        scope.chatKind === 'group'
          ? 'This is a PUBLIC group chat.'
          : 'This is a private chat with one user.',
        ...(scope.eventId ? [`The conversation is about event id ${scope.eventId}.`] : []),
      ],
    });
    const messages = buildMessages(history, text, this.ai.config.limits.maxInputTokens);

    const ctx: AiRunContext = {
      userId: scope.userId,
      eventId: scope.eventId ?? null,
      conversationId: conversation?.id ?? null,
      assistantType: profile.assistantType,
      model: routeModel(profile, text, { enabled: this.ai.config.economyRouting }),
    };
    const result = await this.ai.stream(
      ctx,
      {
        instructions,
        messages,
        tools,
        maxSteps: profile.maxSteps,
        maxOutputTokens: profile.maxOutputTokens,
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      },
      input.onText,
    );

    const reply =
      result.text.trim() ||
      (scope.pendingActionIds.length > 0 ? translateError(PENDING_FALLBACK, scope.locale) : '☃️ …');
    if (conversation) {
      await this.conversations.append(conversation.id, [
        { role: 'user', text },
        { role: 'assistant', text: reply },
      ]);
      // Housekeeping must never fail a turn the user already got an answer for.
      this.compact(conversation.id, scope).catch((err: unknown) =>
        this.logger.warn({ err }, 'Conversation compaction failed'),
      );
    }
    return { text: reply, profile: profileId, pendingActionIds: scope.pendingActionIds };
  }

  private async compact(conversationId: string, scope: AiScope): Promise<void> {
    await this.conversations.compactIfNeeded(conversationId, async (previous, older) => {
      const transcript = older.map((m) => `${m.role}: ${m.text}`).join('\n');
      const out = await this.ai.text(
        {
          userId: scope.userId,
          eventId: scope.eventId ?? null,
          conversationId,
          assistantType: 'GENERAL',
          model: 'structured',
        },
        {
          instructions: PROFILES.SUMMARIZER.prompt,
          messages: [
            {
              role: 'user',
              content: `${previous ? `Existing summary:\n${previous}\n\n` : ''}Conversation to fold in:\n${transcript}`,
            },
          ],
          maxSteps: 1,
          maxOutputTokens: PROFILES.SUMMARIZER.maxOutputTokens,
        },
      );
      return out.text;
    });
  }
}
