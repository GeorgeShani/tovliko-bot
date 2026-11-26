import { describe, expect, it } from 'vitest';
import type { EventRow } from '@/database/schema/index.js';
import { renderDashboard } from '@/modules/dashboards/dashboard-view.js';
import {
  PARTICIPANT_REMOVE_PATTERN,
  renderPanel,
  renderParticipantsMenu,
} from '@/modules/events/event-panel-view.js';
import {
  participantsAlert,
  renderParticipantList,
} from '@/modules/participants/participant-views.js';
import { renderPrivateDashboard } from '@/modules/topics/private-views.js';

const base: EventRow = {
  id: '11111111-1111-4111-8111-111111111111',
  groupId: '22222222-2222-4222-8222-222222222222',
  organizerId: '33333333-3333-4333-8333-333333333333',
  name: 'Friends',
  description: null,
  status: 'REGISTRATION_OPEN',
  currency: 'GEL',
  budgetMinMinor: 5000,
  budgetMaxMinor: 10000,
  registrationDeadline: new Date('2026-12-10T19:59:00Z'),
  exchangeDate: new Date('2026-12-25T19:59:00Z'),
  timezone: 'Asia/Tbilisi',
  minParticipants: 3,
  maxParticipants: 10,
  anonymousMessagingEnabled: true,
  aiEnabled: true,
  aiWebSearchEnabled: false,
  version: 2,
  createdAt: new Date(),
  updatedAt: new Date(),
  completedAt: null,
  archivedAt: null,
  recurring: false,
  previousEventId: null,
  excludePreviousRecipients: true,
};

const dashboard = (status: EventRow['status'], count = 4) =>
  renderDashboard({
    event: { ...base, status },
    organizer: { firstName: 'Alex' },
    participantCount: count,
    botUsername: 'TovlikoBot',
  });
const labels = (status: EventRow['status']) =>
  dashboard(status)
    .buttons.flat()
    .map((b) => b.text);

describe('group dashboard buttons', () => {
  it('shows Join and Leave only while registration is open', () => {
    expect(labels('REGISTRATION_OPEN')).toEqual(
      expect.arrayContaining(['🎁 Join', '🚪 Leave', '👥 Participants', '💬 Open Private Space']),
    );
    expect(labels('REGISTRATION_CLOSED')).not.toContain('🎁 Join');
    expect(labels('REGISTRATION_CLOSED')).toContain('🚪 Leave');
    expect(labels('DRAFT')).toEqual(['⚙️ Event Settings']);
  });

  it('removes Join/Leave after the draw and all buttons when finished', () => {
    expect(labels('DRAW_COMPLETED')).not.toContain('🚪 Leave');
    expect(labels('CANCELLED')).toEqual([]);
  });

  it('uses short callback data that never carries user data', () => {
    for (const b of dashboard('REGISTRATION_OPEN').buttons.flat()) {
      if (b.callbackData) {
        expect(b.callbackData.length).toBeLessThanOrEqual(64);
        expect(b.callbackData).toMatch(/^(jn|lv|ps|pv|rv|dr):[0-9a-f-]{36}$/);
      }
    }
  });

  it('shows the count against the limit', () => {
    expect(dashboard('REGISTRATION_OPEN', 4).text).toContain('Participants: 4 / 10');
  });
});

describe('participant lists', () => {
  it('escapes names in the HTML list', () => {
    const html = renderParticipantList('A <b>', [{ firstName: '<i>Eve</i>' }]);
    expect(html).toContain('&lt;i&gt;Eve&lt;/i&gt;');
    expect(html).not.toContain('<i>');
  });

  it('keeps the callback alert within Telegram’s 200 character limit', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ firstName: `Participant${i}` }));
    const alert = participantsAlert(many);
    expect(alert.length).toBeLessThanOrEqual(200);
    expect(alert).toMatch(/…\+\d+$/);
    expect(participantsAlert([])).toContain('Nobody');
    expect(participantsAlert([{ firstName: 'Ann' }, { firstName: 'Bo' }])).toBe('👥 2: Ann, Bo');
  });
});

describe('private dashboard', () => {
  it('before the draw shows no recipient', () => {
    const text = renderPrivateDashboard({ event: base }).text;
    expect(text).toContain('Friends');
    expect(text).toContain('50–100 GEL');
    expect(text).not.toMatch(/Recipient:/);
  });

  it('after the draw shows only the recipient and escapes names', () => {
    const view = renderPrivateDashboard({
      event: { ...base, status: 'DRAW_COMPLETED' },
      recipientName: '<b>Mariam</b>',
      giftStatus: 'NOT_PURCHASED',
    });
    expect(view.text).toContain('Recipient: &lt;b&gt;Mariam&lt;/b&gt;');
    expect(view.text).toContain('Your gift: Not purchased');
    expect(view.buttons.flat().map((b) => b.text)).toContain('📝 Recipient Wishlist');
  });
});

describe('organizer panel', () => {
  it('shows aggregate stats and a participants entry', () => {
    const view = renderPanel(base, { participants: 5, privateChatReady: 3 });
    expect(view.text).toContain('Participants: 5');
    expect(view.text).toContain('Private chats connected: 3/5');
    expect(view.buttons.flat().map((b) => b.text)).toContain('👥 Participants');
  });

  it('does not offer participants before registration opens', () => {
    const view = renderPanel({ ...base, status: 'DRAFT' });
    expect(view.buttons.flat().map((b) => b.text)).not.toContain('👥 Participants');
  });

  it('offers removal only before the draw', () => {
    const people = [{ participantId: '44444444-4444-4444-8444-444444444444', firstName: 'Ann' }];
    const open = renderParticipantsMenu(base, people);
    const removeBtn = open.buttons.flat().find((b) => b.text.startsWith('❌'));
    expect(removeBtn?.callbackData).toMatch(PARTICIPANT_REMOVE_PATTERN);
    const drawn = renderParticipantsMenu({ ...base, status: 'DRAW_COMPLETED' }, people);
    expect(drawn.buttons.flat().some((b) => b.text.startsWith('❌'))).toBe(false);
  });
});

describe('organizer panel: AI preferences', () => {
  const labels = (ai?: { available: boolean; webAvailable: boolean }, over: object = {}) =>
    renderPanel({ ...base, ...over } as EventRow, undefined, ai)
      .buttons.flat()
      .map((b) => b.text);

  it('offers nothing AI-related when AI is unavailable', () => {
    expect(labels()).not.toContain('🤖 Turn AI off');
    expect(renderPanel(base).text).not.toContain('AI features');
  });
  it('lets organizers switch AI and web research per event', () => {
    const both = labels({ available: true, webAvailable: true });
    expect(both).toEqual(expect.arrayContaining(['🤖 Turn AI off', '🔎 Turn web research on']));
    expect(
      labels(
        { available: true, webAvailable: true },
        { aiEnabled: false, aiWebSearchEnabled: false },
      ),
    ).toEqual(expect.arrayContaining(['🤖 Turn AI on']));
    // No web toggle when the bot-wide switch is off, or while AI is off for the event.
    expect(labels({ available: true, webAvailable: false })).not.toContain(
      '🔎 Turn web research on',
    );
    expect(labels({ available: true, webAvailable: true }, { aiEnabled: false })).not.toContain(
      '🔎 Turn web research on',
    );
  });
  it('shows the current settings', () => {
    const text = renderPanel({ ...base, aiWebSearchEnabled: true }, undefined, {
      available: true,
      webAvailable: true,
    }).text;
    expect(text).toContain('AI features: on');
    expect(text).toContain('Web research for gift ideas: on');
  });
});
