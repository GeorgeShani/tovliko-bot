import type { ModelMessage } from 'ai';
import { BASE_PROMPT } from '@/ai/prompts/base.prompt.js';
import type { AiProfile } from '@/ai/profiles.js';
import { estimateTokens } from '@/ai/ai.service.js';

const OPEN_TAG = 'untrusted-data';

/**
 * Wrap user- or web-written text so the model can tell data from instructions.
 * Any attempt to close the wrapper early is neutralized.
 */
export function untrusted(label: string, text: string): string {
  const safe = text.replace(/<\/?\s*untrusted-data[^>]*>/gi, '[removed]');
  return `<${OPEN_TAG} label="${label.replace(/[^a-z0-9_ -]/gi, '')}">\n${safe}\n</${OPEN_TAG}>`;
}

export interface InstructionContext {
  profile: AiProfile;
  locale: 'en' | 'ka';
  now: Date;
  botUsername?: string;
  /** Short, trusted facts about the authenticated scope (never user-written text). */
  scopeNotes?: string[];
  summary?: string | null;
}

/** System instructions: base + profile + authorized scope + (untrusted) summary. */
export function buildInstructions(ctx: InstructionContext): string {
  const profilePrompt = ctx.profile.prompt.replaceAll(
    '{botUsername}',
    ctx.botUsername ?? 'the bot',
  );
  const lines = [
    BASE_PROMPT,
    '',
    profilePrompt,
    '',
    `Today's date: ${ctx.now.toISOString().slice(0, 10)}. User's preferred language: ${ctx.locale === 'ka' ? 'Georgian' : 'English'}.`,
    ...(ctx.scopeNotes ?? []),
  ];
  if (ctx.summary) {
    lines.push('', 'Summary of earlier conversation:', untrusted('summary', ctx.summary));
  }
  return lines.join('\n');
}

export interface HistoryEntry {
  role: 'user' | 'assistant';
  text: string;
}

/**
 * Bounded context: keep the newest history that fits the input budget, then
 * the current user message. Oldest turns are dropped first.
 */
export function buildMessages(
  history: HistoryEntry[],
  userText: string,
  maxInputTokens: number,
  reservedTokens = 2000,
): ModelMessage[] {
  let budget = maxInputTokens - reservedTokens - estimateTokens(userText);
  const kept: HistoryEntry[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]!;
    const cost = estimateTokens(entry.text);
    if (cost > budget) break;
    budget -= cost;
    kept.unshift(entry);
  }
  return [
    ...kept.map((h) => ({ role: h.role, content: h.text }) as ModelMessage),
    { role: 'user', content: userText },
  ];
}
