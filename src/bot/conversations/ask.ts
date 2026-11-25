import { endOfDayInZone, parseIsoDate } from '@/shared/time.js';
import { parseMajorToMinor } from '@/shared/money.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { productUrlSchema } from '@/modules/wishlists/wishlists.service.js';

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export const parsers = {
  name(text: string): Parsed<string> {
    return text.length >= 1 && text.length <= 80
      ? { ok: true, value: text }
      : { ok: false, error: 'Please send a name of 1–80 characters.' };
  },
  description(text: string): Parsed<string> {
    return text.length <= 500
      ? { ok: true, value: text }
      : { ok: false, error: 'Please keep it under 500 characters.' };
  },
  amount(text: string): Parsed<number> {
    const minor = parseMajorToMinor(text);
    return minor === undefined
      ? { ok: false, error: 'Please send an amount like 50 or 49.90.' }
      : { ok: true, value: minor };
  },
  currency(text: string): Parsed<string> {
    const code = text.toUpperCase();
    return /^[A-Z]{3}$/.test(code)
      ? { ok: true, value: code }
      : { ok: false, error: 'Please send a 3-letter currency code, e.g. GEL.' };
  },
  timezone(text: string): Parsed<string> {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: text });
      return { ok: true, value: text };
    } catch {
      return { ok: false, error: 'Unknown time zone. Use a name like Asia/Tbilisi.' };
    }
  },
  /** `YYYY-MM-DD`, interpreted as 23:59 on that day in `timeZone`. */
  endOfDay(timeZone: string) {
    return (text: string): Parsed<Date> => {
      const date = parseIsoDate(text);
      return date
        ? { ok: true, value: endOfDayInZone(date, timeZone) }
        : { ok: false, error: 'Please use the format YYYY-MM-DD, e.g. 2026-12-25.' };
    };
  },
  title(text: string): Parsed<string> {
    return text.length >= 1 && text.length <= 100
      ? { ok: true, value: text }
      : { ok: false, error: 'Please send a title of 1–100 characters.' };
  },
  text(max: number) {
    return (text: string): Parsed<string> =>
      text.length <= max
        ? { ok: true, value: text }
        : { ok: false, error: `Please keep it under ${max} characters.` };
  },
  url(text: string): Parsed<string> {
    const parsed = productUrlSchema.safeParse(text);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, error: 'Please send a link starting with http:// or https://' };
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
      return { ok: false, error: 'Send up to 10 short interests, separated by commas.' };
    }
    return { ok: true, value: items };
  },
  positiveInt(text: string): Parsed<number> {
    const n = Number(text);
    return Number.isInteger(n) && n > 0 && n <= 10000
      ? { ok: true, value: n }
      : { ok: false, error: 'Please send a whole number, e.g. 12.' };
  },
};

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
  options: { skippable?: boolean } = {},
): Promise<T | undefined> {
  await ctx.reply(options.skippable ? `${prompt}\n(/skip to leave it, /cancel to stop)` : prompt);
  for (;;) {
    const reply = await conversation.waitFor('message:text');
    const text = reply.message.text.trim();
    if (options.skippable && text === '/skip') return undefined;
    if (text.startsWith('/')) {
      await ctx.reply('Please answer the question, or send /cancel to stop.');
      continue;
    }
    const parsed = parse(text);
    if (parsed.ok) return parsed.value;
    await ctx.reply(parsed.error);
  }
}
