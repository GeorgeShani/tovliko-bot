import { en, type Messages } from '@/i18n/en.js';
import { ka } from '@/i18n/ka.js';
import type { Locale } from '@/i18n/locale.js';

export type { Messages } from '@/i18n/en.js';
export { LOCALES, formatDateIn, isLocale, resolveLocale, type Locale } from '@/i18n/locale.js';
export { translateError } from '@/i18n/errors.js';

const DICTIONARIES: Record<Locale, Messages> = { en, ka };

/** Centralized UI text for a language (PLAN.md §40). */
export function t(locale: Locale = 'en'): Messages {
  return DICTIONARIES[locale];
}
