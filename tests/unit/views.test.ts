import { describe, expect, it } from 'vitest';
import type { EventRow } from '@/database/schema/index.js';
import { renderDashboard } from '@/modules/dashboards/dashboard-view.js';
import { PANEL_CALLBACK_PATTERN, renderPanel } from '@/modules/events/event-panel-view.js';

const event: EventRow = {
  id: '11111111-1111-4111-8111-111111111111',
  groupId: '22222222-2222-4222-8222-222222222222',
  organizerId: '33333333-3333-4333-8333-333333333333',
  name: '<b>Friends</b> & Co',
  description: null,
  status: 'REGISTRATION_OPEN',
  currency: 'GEL',
  budgetMinMinor: 5000,
  budgetMaxMinor: 10000,
  registrationDeadline: new Date('2026-12-10T19:59:00Z'),
  exchangeDate: new Date('2026-12-25T19:59:00Z'),
  timezone: 'Asia/Tbilisi',
  minParticipants: 3,
  maxParticipants: null,
  anonymousMessagingEnabled: true,
  aiEnabled: true,
  aiWebSearchEnabled: false,
  version: 4,
  createdAt: new Date(),
  updatedAt: new Date(),
  completedAt: null,
  archivedAt: null,
  recurring: false,
  previousEventId: null,
  excludePreviousRecipients: true,
};

describe('group dashboard view', () => {
  const view = renderDashboard({
    event,
    organizer: { firstName: 'Alex <3' },
    participantCount: 0,
    botUsername: 'TovlikoBot',
  });

  it('escapes user-controlled text', () => {
    expect(view.text).not.toContain('<b>Friends</b>');
    expect(view.text).toContain('&lt;b&gt;Friends&lt;/b&gt; &amp; Co');
    expect(view.text).toContain('Alex &lt;3');
  });

  it('shows budget, dates and status', () => {
    expect(view.text).toContain('50–100 GEL');
    expect(view.text).toContain('December 10, 2026');
    expect(view.text).toContain('December 25, 2026');
    expect(view.text).toContain('Registration open');
  });

  it('links settings to a private deep link and never leaks secrets', () => {
    const btn = view.buttons.flat().find((b) => b.url)!;
    expect(btn.url).toBe(`https://t.me/TovlikoBot?start=manage_${event.id}`);
  });

  it('has no buttons once cancelled', () => {
    const done = renderDashboard({
      event: { ...event, status: 'CANCELLED' },
      organizer: { firstName: 'A' },
      participantCount: 0,
      botUsername: 'TovlikoBot',
    });
    expect(done.buttons).toEqual([]);
  });
});

describe('organizer panel', () => {
  it('callback data fits Telegram limit and matches the pattern', () => {
    const view = renderPanel(event);
    for (const row of view.buttons) {
      for (const b of row) {
        expect(b.callbackData!.length).toBeLessThanOrEqual(64);
        expect(PANEL_CALLBACK_PATTERN.test(b.callbackData!)).toBe(true);
      }
    }
  });

  it('offers the action matching the current status', () => {
    const labels = (status: EventRow['status']) =>
      renderPanel({ ...event, status })
        .buttons.flat()
        .map((b) => b.text);
    expect(labels('DRAFT')).toContain('▶️ Open registration');
    expect(labels('REGISTRATION_OPEN')).toContain('⏸ Close registration');
    expect(labels('REGISTRATION_CLOSED')).toContain('▶️ Reopen registration');
    // A cancelled event can only be archived.
    expect(labels('CANCELLED')).toEqual(['🗄 Archive event']);
    expect(labels('COMPLETED')).toEqual(
      expect.arrayContaining(["🎄 Start next year's event", '🗄 Archive event']),
    );
    expect(labels('REGISTRATION_OPEN')).toContain('🚫 Exclusions');
    expect(labels('DRAW_COMPLETED')).not.toContain('🚫 Exclusions');
  });
});
