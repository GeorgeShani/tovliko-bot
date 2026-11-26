import { describe, expect, it } from 'vitest';
import type { EventRow } from '@/database/schema/index.js';
import { renderNotification } from '@/modules/notifications/templates.js';
import {
  PRIVATE_PATTERNS,
  renderDrawAnnouncement,
  renderDrawConfirm,
  renderEventPicker,
  renderMyWishlist,
  renderRecipientWishlist,
  renderRemoveItemMenu,
  renderRevealCard,
} from '@/modules/topics/private-views.js';
import type { WishlistView } from '@/modules/wishlists/wishlists.service.js';
import { productUrlSchema } from '@/modules/wishlists/wishlists.service.js';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const event = {
  id: EVENT_ID,
  name: 'Friends <3',
  currency: 'GEL',
  budgetMinMinor: 5000,
  budgetMaxMinor: 10000,
  exchangeDate: new Date('2026-12-25T19:59:00Z'),
  timezone: 'Asia/Tbilisi',
  version: 3,
} as EventRow;

const wishlist: WishlistView = {
  ownerName: 'Mariam <b>',
  ownerUserId: 'user-1',
  wishlist: {
    id: 'w',
    participantId: 'p',
    preferences: 'Books & <tea>',
    restrictions: 'No perfume',
    interests: ['coffee'],
    updatedAt: new Date(),
  },
  items: [
    {
      id: '22222222-2222-4222-8222-222222222222',
      wishlistId: 'w',
      title: 'Sci-fi <novel>',
      description: 'hard',
      productUrl: 'https://example.com/a?x=1&y=2',
      estimatedPriceMinor: 3550,
      createdAt: new Date(),
    },
  ],
};

const allCallbacks = (views: { buttons: { callbackData?: string }[][] }[]) =>
  views.flatMap((v) => v.buttons.flat()).flatMap((b) => (b.callbackData ? [b.callbackData] : []));

describe('private callback data', () => {
  it('stays within Telegram limits and matches a handler pattern', () => {
    const patterns = Object.values(PRIVATE_PATTERNS);
    const views = [
      renderRevealCard({ event, recipientName: 'Mariam', wishlist }),
      renderRecipientWishlist(EVENT_ID, wishlist),
      renderMyWishlist(EVENT_ID, wishlist),
      renderRemoveItemMenu(EVENT_ID, wishlist),
      renderEventPicker([{ eventId: EVENT_ID, name: 'Friends' }], 'my'),
      renderEventPicker([{ eventId: EVENT_ID, name: 'Friends' }], 'rv'),
      renderEventPicker([{ eventId: EVENT_ID, name: 'Friends' }], 'wl'),
      renderDrawConfirm(event, 8),
      renderDrawAnnouncement(event),
    ];
    for (const data of allCallbacks(views)) {
      expect(data.length).toBeLessThanOrEqual(64);
      // Group announcement buttons (rv/pv) and the organizer panel (ev:) have their own handlers.
      const known = patterns.some((p) => p.test(data)) || /^(pv|ev):/.test(data);
      expect(known, data).toBe(true);
    }
  });
});

describe('views never leak or inject', () => {
  it('escapes user-controlled text everywhere', () => {
    const html = [
      renderRevealCard({ event, recipientName: '<i>Mariam</i>', wishlist }).text,
      renderRecipientWishlist(EVENT_ID, wishlist).text,
      renderMyWishlist(EVENT_ID, wishlist).text,
      renderDrawConfirm(event, 3).text,
    ].join('\n');
    expect(html).not.toContain('<i>Mariam');
    expect(html).not.toContain('<novel>');
    expect(html).not.toContain('<tea>');
    expect(html).toContain('Sci-fi &lt;novel&gt;');
    expect(html).toContain('x=1&amp;y=2');
  });

  it('the public announcement contains no assignment information', () => {
    const view = renderDrawAnnouncement(event);
    expect(view.text).not.toMatch(/recipient is/i);
    expect(view.buttons.flat().map((b) => b.callbackData)).toEqual([
      `rv:${EVENT_ID}`,
      `pv:${EVENT_ID}`,
    ]);
  });

  it('notifications carry only a reveal button, never names', () => {
    const view = renderNotification('ASSIGNMENT_AVAILABLE', event)!;
    expect(view.buttons[0]![0]!.callbackData).toBe(`rv:${EVENT_ID}`);
    expect(view.text).not.toMatch(/Mariam/);
    expect(renderNotification('EVENT_COMPLETED', event)).toBeNull();
  });

  it('the reveal card shows the wishlist preview', () => {
    const text = renderRevealCard({ event, recipientName: 'Mariam', wishlist }).text;
    expect(text).toContain('Mariam');
    expect(text).toContain('50–100 GEL');
    expect(text).toContain('- Sci-fi &lt;novel&gt;');
  });
});

describe('product urls', () => {
  it('accepts plain http(s) links only', () => {
    expect(productUrlSchema.safeParse('https://example.com/x').success).toBe(true);
    expect(productUrlSchema.safeParse('http://example.com').success).toBe(true);
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'x',
      'https://a:b@c.d/',
    ]) {
      expect(productUrlSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});
