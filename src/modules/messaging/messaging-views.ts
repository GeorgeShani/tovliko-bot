import type { AnonymousDirection, AnonymousMessageRow } from '@/database/schema/index.js';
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
  options: { blocked?: boolean } = {},
): MessageView {
  const header =
    message.direction === 'TO_RECIPIENT'
      ? '🤫 <b>A message from your Secret Santa</b>'
      : '💬 <b>A reply from your recipient</b>';
  const b = (text: string, action: string): ButtonView => ({
    text,
    callbackData: `am:${message.id}:${action}`,
  });
  return {
    text: `${header}\n\n${escapeHtml(message.content)}`,
    buttons: [
      [b('↩️ Reply anonymously', 'reply'), b('🌐 Translate', 'tr')],
      [b('🚩 Report', 'rp'), options.blocked ? b('✅ Unblock', 'ub') : b('🚫 Block', 'bl')],
    ],
  };
}

export function renderReportConfirm(messageId: string): MessageView {
  return {
    text: '🚩 Report this message? The organizer is told a message was reported (not who sent it), and you will not receive more messages from this person.',
    buttons: [
      [
        { text: '🚩 Yes, report', callbackData: `am:${messageId}:rpy` },
        { text: 'Keep it', callbackData: `am:${messageId}:keep` },
      ],
    ],
  };
}

export function renderMessagingMenu(eventId: string): MessageView {
  return {
    text: [
      '💬 <b>Anonymous messages</b>',
      '',
      'Ask your recipient something without revealing who you are, or write to your own Secret Santa.',
      'Messages are relayed by me; names and usernames are never shown.',
    ].join('\n'),
    buttons: [
      [{ text: '🎁 Ask my recipient', callbackData: `an:${eventId}:to` }],
      [{ text: '🎅 Message my Secret Santa', callbackData: `an:${eventId}:from` }],
      [{ text: '⬅️ Back', callbackData: `my:${eventId}` }],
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
}): MessageView {
  const to = input.direction === 'TO_RECIPIENT' ? 'your recipient' : 'your Secret Santa';
  const risks = [...input.check.warnings, ...(input.aiRisks ?? [])];
  const lines = [`📨 <b>Message to ${to}</b>`, '', escapeHtml(input.draft)];
  if (risks.length > 0) {
    lines.push(
      '',
      '⚠️ <b>This might give you away:</b>',
      ...risks.map((r) => `• ${escapeHtml(r)}`),
    );
  }
  lines.push('', '<i>Warnings are hints only; anonymity cannot be fully guaranteed.</i>');
  const buttons: ButtonView[][] = [
    [
      {
        text: input.check.severe ? '⚠️ Send anyway' : '📨 Send Anonymously',
        callbackData: 'ac:send',
      },
    ],
    [{ text: '✏️ Edit', callbackData: 'ac:edit' }],
  ];
  if (input.aiAvailable) {
    buttons.push([
      ...(input.aiDrafted ? [{ text: '🔄 Another Suggestion', callbackData: 'ac:again' }] : []),
      { text: '🔍 Check for hints', callbackData: 'ac:chk' },
    ]);
    buttons.push([
      { text: '🌐 → English', callbackData: 'ac:tr_en' },
      { text: '🌐 → ქართული', callbackData: 'ac:tr_ka' },
    ]);
  }
  buttons.push([{ text: '❌ Cancel', callbackData: 'ac:no' }]);
  return { text: lines.join('\n'), buttons };
}
