import { describe, expect, it } from 'vitest';
import { eventConfigSchema } from '@/modules/events/event-config.js';
import {
  EVENT_STATUSES,
  canTransition,
  isActiveStatus,
  isEditableStatus,
} from '@/modules/events/event-lifecycle.js';

describe('event lifecycle', () => {
  it('allows the transitions in the plan', () => {
    expect(canTransition('DRAFT', 'REGISTRATION_OPEN')).toBe(true);
    expect(canTransition('REGISTRATION_OPEN', 'REGISTRATION_CLOSED')).toBe(true);
    expect(canTransition('REGISTRATION_CLOSED', 'REGISTRATION_OPEN')).toBe(true);
    expect(canTransition('REGISTRATION_CLOSED', 'DRAW_COMPLETED')).toBe(true);
    expect(canTransition('DRAW_COMPLETED', 'COMPLETED')).toBe(true);
    expect(canTransition('COMPLETED', 'ARCHIVED')).toBe(true);
    expect(canTransition('CANCELLED', 'ARCHIVED')).toBe(true);
  });

  it('forbids skipping steps and leaving final states', () => {
    expect(canTransition('DRAFT', 'DRAW_COMPLETED')).toBe(false);
    expect(canTransition('REGISTRATION_OPEN', 'DRAW_COMPLETED')).toBe(false);
    expect(canTransition('DRAW_COMPLETED', 'REGISTRATION_OPEN')).toBe(false);
    expect(canTransition('CANCELLED', 'REGISTRATION_OPEN')).toBe(false);
    expect(canTransition('ARCHIVED', 'CANCELLED')).toBe(false);
  });

  it('every non-final status can be cancelled', () => {
    for (const s of EVENT_STATUSES.filter(isActiveStatus)) {
      expect(canTransition(s, 'CANCELLED')).toBe(true);
    }
  });

  it('settings are editable only before the draw', () => {
    expect(isEditableStatus('DRAFT')).toBe(true);
    expect(isEditableStatus('REGISTRATION_CLOSED')).toBe(true);
    expect(isEditableStatus('DRAW_COMPLETED')).toBe(false);
  });
});

describe('event config validation', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const valid = {
    name: 'University Secret Santa',
    currency: 'GEL',
    budgetMinMinor: 5000,
    budgetMaxMinor: 10000,
    registrationDeadline: new Date('2026-12-10T19:59:00Z'),
    exchangeDate: new Date('2026-12-25T19:59:00Z'),
    timezone: 'Asia/Tbilisi',
  };
  const parse = (over: object = {}) =>
    eventConfigSchema({ requireFutureDeadlineAfter: now }).safeParse({ ...valid, ...over });

  it('accepts a valid config and defaults min participants to 3', () => {
    const r = parse();
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.minParticipants).toBe(3);
  });

  it('rejects max budget below min', () => {
    expect(parse({ budgetMaxMinor: 100 }).success).toBe(false);
  });

  it('rejects exchange before deadline', () => {
    expect(parse({ exchangeDate: new Date('2026-12-05T00:00:00Z') }).success).toBe(false);
  });

  it('rejects a deadline in the past', () => {
    expect(parse({ registrationDeadline: new Date('2026-11-01T00:00:00Z') }).success).toBe(false);
  });

  it('rejects bad currency, time zone and participant limits', () => {
    expect(parse({ currency: 'gel' }).success).toBe(false);
    expect(parse({ timezone: 'Mars/Olympus' }).success).toBe(false);
    expect(parse({ maxParticipants: 2 }).success).toBe(false);
    expect(parse({ minParticipants: 2 }).success).toBe(false);
  });
});
