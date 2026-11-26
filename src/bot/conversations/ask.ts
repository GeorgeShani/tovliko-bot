import { endOfDayInZone, parseIsoDate } from '@/shared/time.js';
import { parseMajorToMinor } from '@/shared/money.js';
import { t, type Locale } from '@/i18n/index.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { productUrlSchema } from '@/modules/wishlists/wishlists.service.js';

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Input parsers whose error messages speak the user's language. */
export function parsersFor(locale: Locale) {
  const e = t(locale).parse;
  return {
    name(text: string): Parsed<string> {
      return text.length >= 1 && text.length <= 80
        ? { ok: true, value: text }
        : { ok: false, error: e.name };
    },
    description(text: string): Parsed<string> {
      return text.length <= 500 ? { ok: true, value: text } : { ok: false, error: e.description };
    },
    amount(text: string): Parsed<number> {
      const minor = parseMajorToMinor(text);
      return minor === undefined ? { ok: false, error: e.amount } : { ok: true, value: minor };
    },
    currency(text: string): Parsed<string> {
      const code = text.toUpperCase();
      return /^[A-Z]{3}$/.test(code) ? { ok: true, value: code } : { ok: false, error: e.currency };
    },
    timezone(text: string): Parsed<string> {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: text });
        return { ok: true, value: text };
      } catch {
        return { ok: false, error: e.timezone };
      }
    },
    /** `YYYY-MM-DD`, interpreted as 23:59 on that day in `timeZone`. */
    endOfDay(timeZone: string) {
      return (text: string): Parsed<Date> => {
        const date = parseIsoDate(text);
        return date
          ? { ok: true, value: endOfDayInZone(date, timeZone) }
          : { ok: false, error: e.date };
      };
    },
    title(text: string): Parsed<string> {
      return text.length >= 1 && text.length <= 100
        ? { ok: true, value: text }
        : { ok: false, error: e.title };
    },
    text(max: number) {
      return (text: string): Parsed<string> =>
        text.length <= max ? { ok: true, value: text } : { ok: false, error: e.tooLong(max) };
    },
    url(text: string): Parsed<string> {
      const parsed = productUrlSchema.safeParse(text);
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: e.url };
    },
    /** Comma-separated list, e.g. "coffee, sci-fi books, vinyl". */
    interests(text: string): Parsed<string[]> {
      const items = [
        ...new Set(
          text
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];
      if (items.length === 0 || items.length > 10 || items.some((s) => s.length > 40)) {
        return { ok: false, error: e.interests };
      }
      return { ok: true, value: items };
    },
    positiveInt(text: string): Parsed<number> {
      const n = Number(text);
      return Number.isInteger(n) && n > 0 && n <= 10000
        ? { ok: true, value: n }
        : { ok: false, error: e.positiveInt };
    },
  };
}

/** English parsers (kept for callers and tests that do not localize). */
export const parsers = parsersFor('en');

/**
 * Prompt until the answer parses. `/skip` returns undefined when allowed.
 * Other slash commands are rejected so they are never taken as answers
 * (`/cancel` is handled globally before conversations run).
 */
export async function ask<T>(
  conversation: BotConversation,
  ctx: ConvContext,
  prompt: string,
  parse: (text: string) => Parsed<T>,
  options: { skippable?: boolean; locale?: Locale } = {},
): Promise<T | undefined> {
  const c = t(options.locale ?? 'en').common;
  await ctx.reply(options.skippable ? `${prompt}\n${c.skipHint}` : prompt);
  for (;;) {
    const reply = await conversation.waitFor('message:text');
    const text = reply.message.text.trim();
    if (options.skippable && text === '/skip') return undefined;
    if (text.startsWith('/')) {
      await ctx.reply(c.answerOrCancel);
      continue;
    }
    const parsed = parse(text);
    if (parsed.ok) return parsed.value;
    await ctx.reply(parsed.error);
  }
}
