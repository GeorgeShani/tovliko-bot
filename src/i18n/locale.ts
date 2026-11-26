export const LOCALES = ['en', 'ka'] as const;
export type Locale = (typeof LOCALES)[number];

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/**
 * The language to talk to a user in: an explicit choice (/language) wins,
 * then the Telegram client language, then the deployment default.
 */
export function resolveLocale(
  user: { locale?: string | null; languageCode?: string | null } | null | undefined,
  fallback: Locale = 'en',
): Locale {
  if (isLocale(user?.locale)) return user.locale;
  const tg = user?.languageCode?.toLowerCase() ?? '';
  if (tg.startsWith('ka')) return 'ka';
  if (tg.startsWith('en')) return 'en';
  return fallback;
}

const INTL_LOCALE: Record<Locale, string> = { en: 'en-US', ka: 'ka-GE' };

/** Calendar date in the event's time zone, e.g. "December 25, 2026" / "25 დეკემბერი, 2026". */
export function formatDateIn(locale: Locale, date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    timeZone,
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}
