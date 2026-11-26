import { describe, expect, it } from 'vitest';
import { routeModel } from '@/ai/routing.js';
import { researchRequest, withoutRepeats } from '@/ai/gift-advisor/research.js';
import { PROFILES } from '@/ai/profiles.js';
import { en } from '@/i18n/en.js';
import { ka } from '@/i18n/ka.js';
import { formatDateIn, resolveLocale, t, translateError } from '@/i18n/index.js';
import { nextEditionName, nextYear } from '@/modules/events/events.service.js';

/** Every leaf path of a dictionary, with the kind of value found there. */
function shape(obj: object, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') Object.assign(out, shape(v as object, path));
    else out[path] = typeof v;
  }
  return out;
}

describe('localization', () => {
  it('Georgian has exactly the same keys and value kinds as English', () => {
    expect(shape(ka)).toEqual(shape(en));
  });

  it('Georgian texts are actually translated', () => {
    const leaves = (o: object): unknown[] =>
      Object.values(o).flatMap((v) => (v && typeof v === 'object' ? leaves(v as object) : [v]));
    const enStrings = leaves(en).filter((v): v is string => typeof v === 'string');
    const kaStrings = leaves(ka).filter((v): v is string => typeof v === 'string');
    const same = kaStrings.filter((s, i) => s === enStrings[i] && /[a-z]{4}/i.test(s));
    // Only the bilingual language-picker prompts may match.
    expect(same.length).toBeLessThanOrEqual(2);
    expect(t('ka').panel.exclusions).toContain('გამონაკლის');
  });

  it('picks the explicit choice, then the Telegram language, then the default', () => {
    expect(resolveLocale({ locale: 'ka', languageCode: 'en' })).toBe('ka');
    expect(resolveLocale({ locale: null, languageCode: 'ka' })).toBe('ka');
    expect(resolveLocale({ locale: null, languageCode: 'de' }, 'ka')).toBe('ka');
    expect(resolveLocale(undefined)).toBe('en');
  });

  it('formats dates in Georgian', () => {
    const d = new Date('2026-12-25T19:59:00Z');
    expect(formatDateIn('en', d, 'Asia/Tbilisi')).toBe('December 25, 2026');
    expect(formatDateIn('ka', d, 'Asia/Tbilisi')).toMatch(/დეკემბერი/);
  });

  it('translates service errors, including ones with values in them', () => {
    expect(translateError('Event not found.', 'ka')).toBe('ღონისძიება ვერ მოიძებნა.');
    expect(translateError('At least 3 participants are needed (currently 2).', 'ka')).toBe(
      'საჭიროა მინიმუმ 3 მონაწილე (ახლა 2-ია).',
    );
    expect(
      translateError(
        'The exclusions make a fair draw impossible. Nobody is left for: Nino. Remove an exclusion, then try again.',
        'ka',
      ),
    ).toContain('Nino');
    expect(translateError('Something unknown.', 'ka')).toBe('Something unknown.');
    expect(translateError('Event not found.', 'en')).toBe('Event not found.');
  });
});

describe('recurring helpers', () => {
  it('moves dates one calendar year ahead', () => {
    expect(nextYear(new Date('2026-12-25T19:59:00Z')).toISOString()).toBe(
      '2027-12-25T19:59:00.000Z',
    );
    expect(nextYear(new Date('2028-02-29T12:00:00Z')).toISOString()).toBe(
      '2029-02-28T12:00:00.000Z',
    );
  });

  it('bumps a year in the event name', () => {
    expect(nextEditionName('Office Santa 2026', 2027)).toBe('Office Santa 2027');
    expect(nextEditionName('Friends', 2027)).toBe('Friends');
  });
});

describe('model routing', () => {
  const on = { enabled: true };
  it('sends short, simple questions to the economical model', () => {
    expect(routeModel(PROFILES.GENERAL, 'When is the exchange?', on)).toBe('structured');
    expect(routeModel(PROFILES.PUBLIC_GROUP, 'როდის არის გაცვლა?', on)).toBe('structured');
  });

  it('keeps complex, long, organizer and disabled cases on the configured model', () => {
    expect(routeModel(PROFILES.GENERAL, 'Any gift ideas for a coffee lover?', on)).toBe(
      'assistant',
    );
    expect(routeModel(PROFILES.GENERAL, 'x'.repeat(200), on)).toBe('assistant');
    expect(routeModel(PROFILES.GENERAL, 'When? Where?', on)).toBe('assistant');
    expect(routeModel(PROFILES.ORGANIZER, 'When is it?', on)).toBe('assistant');
    expect(routeModel(PROFILES.GENERAL, 'When is it?', { enabled: false })).toBe('assistant');
  });
});

describe('gift research', () => {
  it('targets the local market and carries only coarse, cleaned signals', () => {
    const r = researchRequest({
      currency: 'GEL',
      budgetMin: 5000,
      budgetMax: 10000,
      interests: ['coffee', 'books<script>\n'],
      locale: 'en',
      avoidTitles: ['Mug'],
    });
    expect(r.instructions).toContain('Georgia');
    expect(r.query).toContain('50–100 GEL');
    expect(r.query).not.toContain('<');
    expect(r.query).toContain('Avoid products similar to: Mug');
  });

  it('drops ideas that were already shown, ignoring case and punctuation', () => {
    const out = withoutRepeats(
      [{ title: 'Tea Tin!' }, { title: 'Kettle' }, { title: 'kettle' }],
      ['tea tin'],
    );
    expect(out.map((r) => r.title)).toEqual(['Kettle']);
  });
});
