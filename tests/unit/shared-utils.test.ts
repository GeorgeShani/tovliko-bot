import { describe, expect, it } from 'vitest';
import { escapeHtml } from '@/shared/html.js';
import { formatBudget, formatMinor, parseMajorToMinor } from '@/shared/money.js';
import { endOfDayInZone, isValidTimeZone, parseIsoDate } from '@/shared/time.js';

describe('money', () => {
  it('parses amounts into minor units', () => {
    expect(parseMajorToMinor('50')).toBe(5000);
    expect(parseMajorToMinor('49.9')).toBe(4990);
    expect(parseMajorToMinor('49,90')).toBe(4990);
    expect(parseMajorToMinor('0')).toBe(0);
  });
  it('rejects garbage', () => {
    for (const bad of ['', 'abc', '-5', '1.234', '1e3', '5 GEL']) {
      expect(parseMajorToMinor(bad)).toBeUndefined();
    }
  });
  it('formats', () => {
    expect(formatMinor(5000)).toBe('50');
    expect(formatMinor(4990)).toBe('49.90');
    expect(formatBudget(5000, 10000, 'GEL')).toBe('50–100 GEL');
  });
});

describe('time', () => {
  it('parses strict ISO dates', () => {
    expect(parseIsoDate('2026-12-25')).toEqual({ year: 2026, month: 12, day: 25 });
    expect(parseIsoDate('2026-02-30')).toBeUndefined();
    expect(parseIsoDate('25.12.2026')).toBeUndefined();
  });
  it('validates time zones', () => {
    expect(isValidTimeZone('Asia/Tbilisi')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });
  it('computes end of day in a zone (Tbilisi is UTC+4)', () => {
    const d = endOfDayInZone({ year: 2026, month: 12, day: 25 }, 'Asia/Tbilisi');
    expect(d.toISOString()).toBe('2026-12-25T19:59:00.000Z');
  });
  it('respects daylight saving time', () => {
    const summer = endOfDayInZone({ year: 2026, month: 7, day: 1 }, 'Europe/Berlin');
    const winter = endOfDayInZone({ year: 2026, month: 12, day: 1 }, 'Europe/Berlin');
    expect(summer.toISOString()).toBe('2026-07-01T21:59:00.000Z');
    expect(winter.toISOString()).toBe('2026-12-01T22:59:00.000Z');
  });
});

describe('html', () => {
  it('escapes markup characters', () => {
    expect(escapeHtml('<b>&x</b>')).toBe('&lt;b&gt;&amp;x&lt;/b&gt;');
  });
});
