import type { AnonymousDirection, AnonymousMessageRow } from '@/database/schema/index.js';
import { t, translateError, type Locale } from '@/i18n/index.js';
import type { ButtonView, MessageView } from '@/modules/dashboards/chat-gateway.js';
import type { DisclosureCheck } from '@/modules/messaging/disclosure.js';
import { escapeHtml } from '@/shared/html.js';

/*
 * Callback data:
 *   an:<eventId>:(to|from|menu)                  start: to my recipient / to my Santa / menu
 *   am:<messageId>:(reply|tr|rp|rpy|keep|bl|ub)  act on a received message
 *   ac:<action>                                  inside the compose flow (the conversation)
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const MESSAGING_PATTERNS = {
  start: new RegExp(`^an:(${UUID}):(to|from|menu)$`),
  message: new RegExp(`^am:(${UUID}):(reply|tr|rp|rpy|keep|bl|ub)$`),
} as const;

export const directionFromStart = (kind: 'to' | 'from'): AnonymousDirection =>
  kind === 'to' ? 'TO_RECIPIENT' : 'TO_SANTA';

/** A received message, recreated by the bot: no sender name, username or id. */
export function renderIncomingMessage(
  message: Pick<AnonymousMessageRow, 'id' | 'direction' | 'content'>,
  options: { blocked?: boolean; locale?: Locale } = {},
): MessageView {
  const a = t(options.locale ?? 'en').anon;
  const header = message.direction === 'TO_RECIPIENT' ? a.fromSanta : a.fromRecipient;
  const b = (text: string, action: string): ButtonView => ({
    text,
    callbackData: `am:${message.id}:${action}`,
  });
  return {
    text: `${header}\n\n${escapeHtml(message.content)}`,
    buttons: [
      [b(a.reply, 'reply'), b(a.translate, 'tr')],
      [b(a.report, 'rp'), options.blocked ? b(a.unblock, 'ub') : b(a.block, 'bl')],
    ],
  };
}

export function renderReportConfirm(messageId: string, locale: Locale = 'en'): MessageView {
  const a = t(locale).anon;
  return {
    text: a.reportConfirm,
    buttons: [
      [
        { text: a.reportYes, callbackData: `am:${messageId}:rpy` },
        { text: a.keep, callbackData: `am:${messageId}:keep` },
      ],
    ],
  };
}

export function renderMessagingMenu(eventId: string, locale: Locale = 'en'): MessageView {
  const m = t(locale);
  return {
    text: [m.anon.menuTitle, '', m.anon.menuBody].join('\n'),
    buttons: [
      [{ text: m.anon.askRecipient, callbackData: `an:${eventId}:to` }],
      [{ text: m.anon.messageSanta, callbackData: `an:${eventId}:from` }],
      [{ text: m.common.back, callbackData: `my:${eventId}` }],
    ],
  };
}

/** The sender's last look before sending, including advisory disclosure warnings. */
export function renderSendPreview(input: {
  direction: AnonymousDirection;
  draft: string;
  check: DisclosureCheck;
  aiRisks?: string[];
  aiAvailable: boolean;
  aiDrafted: boolean;
  locale?: Locale;
}): MessageView {
  const m = t(input.locale ?? 'en');
  const a = m.anon;
  const to = input.direction === 'TO_RECIPIENT' ? a.toRecipient : a.toSanta;
  const locale = input.locale ?? 'en';
  const risks = [
    ...input.check.warnings.map((w) => translateError(w, locale)),
    ...(input.aiRisks ?? []),
  ];
  const lines = [a.previewTitle(to), '', escapeHtml(input.draft)];
  if (risks.length > 0) {
    lines.push('', a.mightGiveAway, ...risks.map((r) => `• ${escapeHtml(r)}`));
  }
  lines.push('', a.hintsOnly);
  const buttons: ButtonView[][] = [
    [{ text: input.check.severe ? a.sendAnyway : a.send, callbackData: 'ac:send' }],
    [{ text: a.edit, callbackData: 'ac:edit' }],
  ];
  if (input.aiAvailable) {
    buttons.push([
      ...(input.aiDrafted ? [{ text: a.again, callbackData: 'ac:again' }] : []),
      { text: a.check, callbackData: 'ac:chk' },
    ]);
    buttons.push([
      { text: '🌐 → English', callbackData: 'ac:tr_en' },
      { text: '🌐 → ქართული', callbackData: 'ac:tr_ka' },
    ]);
  }
  buttons.push([{ text: m.common.cancel, callbackData: 'ac:no' }]);
  return { text: lines.join('\n'), buttons };
}
