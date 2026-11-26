import { describe, expect, it } from 'vitest';
import { scrubDraft } from '@/ai/messaging-assistant.service.js';
import { sanitize } from '@/modules/messaging/anonymous-messages.service.js';
import { checkDisclosure } from '@/modules/messaging/disclosure.js';
import {
  MESSAGING_PATTERNS,
  renderIncomingMessage,
  renderMessagingMenu,
  renderReportConfirm,
  renderSendPreview,
} from '@/modules/messaging/messaging-views.js';

const me = { firstName: 'Nino', lastName: 'Beridze', username: 'nino_b' };
const ID = '11111111-1111-4111-8111-111111111111';

describe('identity disclosure checks', () => {
  it('flags the sender’s own name, username, e-mail and phone as severe', () => {
    for (const text of [
      'Hi, Nino here!',
      'love, beridze',
      'ping me at nino_b',
      'mail me: nino@example.com',
      'call +995 555 12 34 56',
    ]) {
      expect(checkDisclosure(text, me), text).toMatchObject({ severe: true });
    }
  });

  it('flags softer hints without blocking', () => {
    expect(checkDisclosure('ask @someone_else', me)).toMatchObject({ severe: false });
    expect(checkDisclosure('ask @someone_else', me).warnings).toContain(
      'It contains an @username.',
    );
    expect(checkDisclosure('see https://example.com', me).warnings).toContain(
      'It contains a link.',
    );
    expect(checkDisclosure("it's me, guess who", me).warnings.join()).toMatch(
      /revealing who you are/,
    );
    expect(checkDisclosure('ეს მე ვარ', me).warnings.join()).toMatch(/revealing who you are/);
  });

  it('works for names in other scripts and avoids partial-word false positives', () => {
    expect(checkDisclosure('გამარჯობა, ნინო აქ არის', { firstName: 'ნინო' }).severe).toBe(true);
    expect(checkDisclosure('I love dominoes', { firstName: 'Nino' }).severe).toBe(false); // "nino" inside a word
    expect(checkDisclosure('al is here', { firstName: 'Al' }).severe).toBe(false); // names under 3 chars are ignored
  });

  it('returns nothing for an innocent question', () => {
    expect(checkDisclosure('What music do you listen to while working?', me)).toEqual({
      warnings: [],
      severe: false,
    });
  });
});

describe('text hygiene', () => {
  it('strips control characters and runaway blank lines', () => {
    expect(sanitize('  hi\u0000\u0007 there\n\n\n\n\nbye  ')).toBe('hi there\n\nbye');
  });
  it('removes links and handles from AI drafts and bounds their length', () => {
    expect(scrubDraft('Check https://x.com/a and t.me/joinchat or @someone please')).toBe(
      'Check and or please',
    );
    expect(scrubDraft('x'.repeat(900))).toHaveLength(500);
  });
});

describe('message views', () => {
  it('show only the content, escaped, with no sender details', () => {
    const view = renderIncomingMessage({
      id: ID,
      direction: 'TO_RECIPIENT',
      content: '<b>Do you like tea?</b>',
    });
    expect(view.text).toContain('A message from your Secret Santa');
    expect(view.text).toContain('&lt;b&gt;Do you like tea?&lt;/b&gt;');
    const labels = view.buttons.flat().map((b) => b.text);
    expect(labels).toEqual(['↩️ Reply anonymously', '🌐 Translate', '🚩 Report', '🚫 Block']);
    expect(
      renderIncomingMessage({ id: ID, direction: 'TO_SANTA', content: 'x' }, { blocked: true })
        .buttons.flat()
        .map((b) => b.text),
    ).toContain('✅ Unblock');
  });

  it('use callback data the handlers recognise, within Telegram limits', () => {
    const datas = [
      ...renderIncomingMessage({ id: ID, direction: 'TO_SANTA', content: 'x' }).buttons.flat(),
      ...renderReportConfirm(ID).buttons.flat(),
      ...renderMessagingMenu(ID).buttons.flat(),
    ].map((b) => b.callbackData!);
    for (const d of datas) {
      expect(d.length).toBeLessThanOrEqual(64);
      expect(
        MESSAGING_PATTERNS.message.test(d) ||
          MESSAGING_PATTERNS.start.test(d) ||
          d.startsWith('my:'),
        d,
      ).toBe(true);
    }
  });

  it('preview warns, asks for "send anyway" on severe hints, and offers AI tools only when available', () => {
    const severe = renderSendPreview({
      direction: 'TO_RECIPIENT',
      draft: 'Nino here <3',
      check: checkDisclosure('Nino here', me),
      aiAvailable: false,
      aiDrafted: false,
    });
    expect(severe.text).toContain('This might give you away');
    expect(severe.text).toContain('Nino here &lt;3');
    expect(severe.text).toContain('cannot be fully guaranteed');
    const labels = severe.buttons.flat().map((b) => b.text);
    expect(labels[0]).toBe('⚠️ Send anyway');
    expect(labels.join()).not.toMatch(/Check for hints|English/);

    const ai = renderSendPreview({
      direction: 'TO_SANTA',
      draft: 'Thank you!',
      check: { warnings: [], severe: false },
      aiRisks: ['Mentions a shared trip'],
      aiAvailable: true,
      aiDrafted: true,
    });
    expect(ai.text).toContain('your Secret Santa');
    expect(ai.text).toContain('Mentions a shared trip');
    expect(ai.buttons.flat().map((b) => b.text)).toEqual(
      expect.arrayContaining([
        '📨 Send Anonymously',
        '🔄 Another Suggestion',
        '🔍 Check for hints',
        '🌐 → English',
        '🌐 → ქართული',
        '❌ Cancel',
      ]),
    );
  });
});
