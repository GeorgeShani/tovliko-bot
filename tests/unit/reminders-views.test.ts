import { describe, expect, it } from 'vitest';
import type { EventRow } from '@/database/schema/index.js';
import { renderCompleteConfirm, renderPanel } from '@/modules/events/event-panel-view.js';
import { renderNotification } from '@/modules/notifications/templates.js';
import { PRIVATE_PATTERNS, giftStatusButtons } from '@/modules/topics/private-views.js';

const ID = '11111111-2222-4333-8444-555555555555';
const event = {
  id: ID,
  name: 'Office <Party>',
  status: 'DRAW_COMPLETED',
  version: 4,
  currency: 'GEL',
  budgetMinMinor: 5000,
  budgetMaxMinor: 10000,
  registrationDeadline: new Date('2026-12-10T19:59:00Z'),
  exchangeDate: new Date('2026-12-25T19:59:00Z'),
  timezone: 'Asia/Tbilisi',
  maxParticipants: null,
  anonymousMessagingEnabled: false,
  aiEnabled: false,
  aiWebSearchEnabled: false,
} as unknown as EventRow;

const callbacks = (rows: { callbackData?: string }[][]) => rows.flat().map((b) => b.callbackData);

describe('gift status buttons', () => {
  it('offer the next step for my own gift', () => {
    expect(callbacks(giftStatusButtons(ID, 'NOT_PURCHASED', undefined))).toEqual([
      `gs:${ID}:purchased`,
    ]);
    expect(callbacks(giftStatusButtons(ID, 'PURCHASED', undefined))).toEqual([
      `gs:${ID}:delivered`,
      `gs:${ID}:notpurchased`,
    ]);
  });

  it('let me confirm the gift I received until it is confirmed', () => {
    expect(callbacks(giftStatusButtons(ID, 'DELIVERED', 'PURCHASED'))).toContain(
      `gs:${ID}:received`,
    );
    expect(callbacks(giftStatusButtons(ID, 'DELIVERED', 'RECEIVED'))).not.toContain(
      `gs:${ID}:received`,
    );
  });

  it('every button matches the callback pattern and fits Telegram limits', () => {
    for (const data of callbacks(giftStatusButtons(ID, 'PURCHASED', 'NOT_PURCHASED'))) {
      expect(data).toMatch(PRIVATE_PATTERNS.giftStatus);
      expect(Buffer.byteLength(data!)).toBeLessThanOrEqual(64);
    }
  });
});

describe('organizer panel after the draw', () => {
  it('shows gift progress counts and a complete action', () => {
    const view = renderPanel(event, {
      participants: 5,
      privateChatReady: 5,
      gifts: { purchased: 3, delivered: 2, received: 1 },
    });
    expect(view.text).toContain('Gifts bought: 3/5');
    expect(view.text).toContain('Gifts received: 1/5');
    expect(callbacks(view.buttons)).toContain(`ev:${ID}:4:complete`);
    expect(callbacks(renderCompleteConfirm(event).buttons)).toContain(`ev:${ID}:4:completeyes`);
  });
});

describe('notification templates', () => {
  const ctx = (now: string, target: 'user' | 'group' = 'user') => ({
    target,
    now: new Date(now),
    botUsername: 'TovlikoBot',
  });

  it('phrase the exchange countdown by distance', () => {
    const t = (now: string) => renderNotification('GIFT_EXCHANGE_APPROACHING', event, ctx(now))!;
    expect(t('2026-12-18T20:00:00Z').text).toContain('7 days');
    expect(t('2026-12-24T19:59:00Z').text).toContain('tomorrow');
    expect(t('2026-12-25T05:00:00Z').text).toContain('today');
  });

  it('escape the event name and never mention people', () => {
    const v = renderNotification(
      'REGISTRATION_CLOSED',
      event,
      ctx('2026-12-10T20:00:00Z', 'group'),
    )!;
    expect(v.text).toContain('Office &lt;Party&gt;');
    expect(v.buttons).toEqual([]);
  });

  it('give organizers a settings link and recipients a receipt button', () => {
    const org = renderNotification('REGISTRATION_CLOSED', event, ctx('2026-12-10T20:00:00Z'))!;
    expect(org.buttons[0]![0]!.url).toContain('TovlikoBot');
    const receipt = renderNotification(
      'GIFT_RECEIPT_CONFIRMATION',
      event,
      ctx('2026-12-26T08:00:00Z'),
    )!;
    expect(receipt.buttons[0]![0]!.callbackData).toBe(`gs:${ID}:received`);
  });
});
