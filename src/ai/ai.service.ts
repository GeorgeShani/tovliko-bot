import {
  Output,
  generateText,
  isStepCount,
  streamText,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import { and, count, eq, gte, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { AiConfig } from '@/ai/config.js';
import { AiError, classifyProviderError } from '@/ai/errors.js';
import type { ModelKey } from '@/ai/providers/openai.provider.js';
import { estimateCostMicroUsd } from '@/ai/usage/pricing.js';
import type { Database } from '@/database/client.js';
import { aiUsage, events, users, type AiAssistantType } from '@/database/schema/index.js';
import type { Logger } from '@/shared/logger.js';

/** Who and what an AI call is for; every call is attributed and limited. */
export interface AiRunContext {
  userId: string;
  eventId?: string | null;
  conversationId?: string | null;
  assistantType: AiAssistantType;
  model: ModelKey;
  /** The call may use web search (counted against the per-user daily limit). */
  webSearch?: boolean;
}

export interface AiCallOptions {
  instructions: string;
  messages: ModelMessage[];
  tools?: ToolSet;
  maxSteps?: number;
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
}

export interface AiTextResult {
  text: string;
  /** URLs returned by web search, if any. */
  sources: string[];
}

export interface AiModelSet {
  models: Record<ModelKey, LanguageModel>;
  ids: Record<ModelKey, string>;
  webSearchTools: () => ToolSet;
}

/** Providers should not retain request data for training or product features. */
const PROVIDER_OPTIONS = { openai: { store: false } };

/** Conservative token estimate (works for Latin and Georgian text alike). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/**
 * The single gateway to the model provider. It enforces, for every call:
 * kill switch, user consent/opt-out, per-event switch, daily and monthly
 * limits, concurrency, input size and timeout — and records usage. Business
 * code never talks to the provider directly.
 */
export class AiService {
  private inFlight = 0;
  private killed = false;

  constructor(
    private readonly db: Database,
    readonly config: AiConfig,
    private readonly provider: AiModelSet | null,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** AI is on only when configured, credentialed and not switched off. */
  isEnabled(): boolean {
    return this.config.enabled && this.provider !== null && !this.killed;
  }

  /** Runtime kill switch (operators); the environment flag still has the final say at startup. */
  setKillSwitch(killed: boolean): void {
    this.killed = killed;
  }

  get webSearchAvailable(): boolean {
    return this.isEnabled() && this.config.webSearchEnabled;
  }

  webSearchTools(): ToolSet {
    return this.provider ? this.provider.webSearchTools() : {};
  }

  /** Reject oversized input before spending money on it. */
  assertInputSize(text: string): void {
    if (estimateTokens(text) > this.config.limits.maxInputTokens) throw new AiError('TOO_LONG');
  }

  /** Eligibility and quota checks (everything except concurrency). */
  async assertCanUse(ctx: Pick<AiRunContext, 'userId' | 'eventId' | 'webSearch'>): Promise<void> {
    if (!this.isEnabled()) throw new AiError('DISABLED');

    const [user] = await this.db.select().from(users).where(eq(users.id, ctx.userId));
    if (!user) throw new AiError('DISABLED');
    if (!user.aiEnabled) throw new AiError('USER_OPTED_OUT');
    if (!user.aiDataConsentAt) throw new AiError('NO_CONSENT');

    let eventAllowsWeb = true;
    if (ctx.eventId) {
      const [event] = await this.db
        .select({ aiEnabled: events.aiEnabled, web: events.aiWebSearchEnabled })
        .from(events)
        .where(eq(events.id, ctx.eventId));
      if (event && !event.aiEnabled) throw new AiError('EVENT_DISABLED');
      eventAllowsWeb = event?.web ?? false;
    }

    const now = this.now();
    const dayStart = startOfUtcDay(now);
    const { limits } = this.config;

    const [perUser] = await this.db
      .select({ n: count() })
      .from(aiUsage)
      .where(and(eq(aiUsage.userId, ctx.userId), gte(aiUsage.createdAt, dayStart)));
    if ((perUser?.n ?? 0) >= limits.maxRequestsPerUserPerDay) throw new AiError('USER_LIMIT');

    if (ctx.eventId) {
      const [perEvent] = await this.db
        .select({ n: count() })
        .from(aiUsage)
        .where(and(eq(aiUsage.eventId, ctx.eventId), gte(aiUsage.createdAt, dayStart)));
      if ((perEvent?.n ?? 0) >= limits.maxRequestsPerEventPerDay) throw new AiError('EVENT_LIMIT');
    }

    if (ctx.webSearch) {
      if (!this.config.webSearchEnabled || !eventAllowsWeb) throw new AiError('DISABLED');
      const [web] = await this.db
        .select({ n: sql<number>`coalesce(sum(${aiUsage.webSearches}), 0)`.mapWith(Number) })
        .from(aiUsage)
        .where(and(eq(aiUsage.userId, ctx.userId), gte(aiUsage.createdAt, dayStart)));
      if ((web?.n ?? 0) >= limits.maxWebSearchesPerUserPerDay) throw new AiError('WEB_LIMIT');
    }

    const [spent] = await this.db
      .select({
        micro: sql<number>`coalesce(sum(${aiUsage.estimatedCostMicroUsd}), 0)`.mapWith(Number),
      })
      .from(aiUsage)
      .where(gte(aiUsage.createdAt, startOfUtcMonth(now)));
    if ((spent?.micro ?? 0) >= limits.monthlyBudgetUsd * 1_000_000) throw new AiError('BUDGET');
  }

  /** Free-form (optionally tool-using) text generation. */
  async text(ctx: AiRunContext, options: AiCallOptions): Promise<AiTextResult> {
    return this.guarded(ctx, options.abortSignal, async (signal, model) => {
      const result = await generateText({
        model,
        instructions: options.instructions,
        messages: options.messages,
        ...(options.tools ? { tools: options.tools } : {}),
        stopWhen: isStepCount(options.maxSteps ?? this.config.limits.maxSteps),
        maxOutputTokens: options.maxOutputTokens ?? this.config.limits.maxOutputTokens,
        abortSignal: signal,
        maxRetries: 2,
        providerOptions: PROVIDER_OPTIONS,
      });
      if (result.finishReason === 'content-filter') throw new AiError('MODERATION');
      return {
        value: { text: result.text, sources: sourceUrls(result.sources) },
        usage: result.usage,
        webSearches: result.toolCalls.filter((c) => c.toolName === 'web_search').length,
      };
    });
  }

  /** Structured generation; the result is validated against `schema` by the SDK. */
  async object<S extends z.ZodType>(
    ctx: AiRunContext,
    options: Omit<AiCallOptions, 'tools'> & { schema: S },
  ): Promise<z.infer<S>> {
    return this.guarded(ctx, options.abortSignal, async (signal, model) => {
      const result = await generateText({
        model,
        instructions: options.instructions,
        messages: options.messages,
        output: Output.object({ schema: options.schema }),
        maxOutputTokens: options.maxOutputTokens ?? this.config.limits.maxOutputTokens,
        abortSignal: signal,
        maxRetries: 2,
        providerOptions: PROVIDER_OPTIONS,
      });
      return { value: result.output as z.infer<S>, usage: result.usage, webSearches: 0 };
    });
  }

  /**
   * Streaming text generation. `onText` receives deltas as they arrive; the
   * complete text is also returned. Stream errors surface as AiError.
   */
  async stream(
    ctx: AiRunContext,
    options: AiCallOptions,
    onText?: (delta: string) => void | Promise<void>,
  ): Promise<AiTextResult> {
    return this.guarded(ctx, options.abortSignal, async (signal, model) => {
      const result = streamText({
        model,
        instructions: options.instructions,
        messages: options.messages,
        ...(options.tools ? { tools: options.tools } : {}),
        stopWhen: isStepCount(options.maxSteps ?? this.config.limits.maxSteps),
        maxOutputTokens: options.maxOutputTokens ?? this.config.limits.maxOutputTokens,
        abortSignal: signal,
        maxRetries: 2,
        providerOptions: PROVIDER_OPTIONS,
        onError: () => undefined, // errors are re-thrown from the stream below
      });
      let text = '';
      for await (const part of result.stream) {
        if (part.type === 'text-delta') {
          text += part.text;
          await onText?.(part.text);
        } else if (part.type === 'error') {
          throw part.error;
        }
      }
      if ((await result.finishReason) === 'content-filter') throw new AiError('MODERATION');
      return {
        value: { text, sources: sourceUrls(await result.sources) },
        usage: await result.usage,
        webSearches: (await result.toolCalls).filter((c) => c.toolName === 'web_search').length,
      };
    });
  }

  private async guarded<T>(
    ctx: AiRunContext,
    external: AbortSignal | undefined,
    body: (
      signal: AbortSignal,
      model: LanguageModel,
    ) => Promise<{ value: T; usage?: LanguageModelUsage; webSearches?: number }>,
  ): Promise<T> {
    await this.assertCanUse(ctx);
    if (this.inFlight >= this.config.limits.maxConcurrentRequests) throw new AiError('BUSY');

    this.inFlight++;
    const started = Date.now();
    const timeout = AbortSignal.timeout(this.config.limits.requestTimeoutMs);
    const signal = external ? AbortSignal.any([timeout, external]) : timeout;
    try {
      const out = await body(signal, this.provider!.models[ctx.model]);
      await this.record(ctx, 'SUCCESS', out.usage, Date.now() - started, out.webSearches ?? 0);
      return out.value;
    } catch (err) {
      const error = classifyProviderError(err, {
        timedOut: timeout.aborted,
        cancelled: external?.aborted === true,
      });
      this.logger.warn(
        { code: error.code, model: ctx.model, assistant: ctx.assistantType },
        'AI call failed',
      );
      const status =
        error.code === 'TIMEOUT'
          ? 'TIMEOUT'
          : error.code === 'INVALID_OUTPUT'
            ? 'INVALID_OUTPUT'
            : error.code === 'CANCELLED'
              ? 'ABORTED'
              : 'ERROR';
      await this.record(ctx, status, undefined, Date.now() - started, 0).catch((e: unknown) =>
        this.logger.error({ err: e }, 'Could not record AI usage'),
      );
      throw error;
    } finally {
      this.inFlight--;
    }
  }

  private async record(
    ctx: AiRunContext,
    status: 'SUCCESS' | 'ERROR' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'ABORTED',
    usage: LanguageModelUsage | undefined,
    durationMs: number,
    webSearches: number,
  ): Promise<void> {
    const model = this.provider!.ids[ctx.model];
    await this.db.insert(aiUsage).values({
      userId: ctx.userId,
      eventId: ctx.eventId ?? null,
      conversationId: ctx.conversationId ?? null,
      provider: 'openai',
      model,
      assistantType: ctx.assistantType,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cachedTokens: usage?.inputTokenDetails.cacheReadTokens ?? null,
      estimatedCostMicroUsd: estimateCostMicroUsd(this.config, model, usage),
      webSearches,
      durationMs: Math.max(0, Math.round(durationMs)),
      status,
    });
  }
}

function sourceUrls(
  sources: readonly { sourceType?: string; url?: string }[] | undefined,
): string[] {
  const urls = new Set<string>();
  for (const s of sources ?? []) if (s.sourceType === 'url' && s.url) urls.add(s.url);
  return [...urls];
}
