import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import type { ChatGateway, EditResult, MessageView } from '@/modules/dashboards/chat-gateway.js';

export function toKeyboard(view: MessageView): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  view.buttons.forEach((row, i) => {
    if (i > 0) keyboard.row();
    for (const b of row) {
      if (b.url) keyboard.url(b.text, b.url);
      else if (b.callbackData) keyboard.text(b.text, b.callbackData);
    }
  });
  return keyboard;
}

function description(err: unknown): string {
  return err instanceof GrammyError ? err.description.toLowerCase() : '';
}

export function createTelegramGateway(api: Api): ChatGateway {
  return {
    async isChatAdmin(chatId, telegramUserId) {
      const member = await api.getChatMember(chatId, telegramUserId);
      return member.status === 'creator' || member.status === 'administrator';
    },

    async isChatMember(chatId, telegramUserId) {
      const member = await api.getChatMember(chatId, telegramUserId);
      return (
        member.status === 'creator' ||
        member.status === 'administrator' ||
        member.status === 'member' ||
        (member.status === 'restricted' && member.is_member)
      );
    },

    async sendMessage(chatId, view) {
      const sent = await api.sendMessage(chatId, view.text, {
        parse_mode: 'HTML',
        reply_markup: toKeyboard(view),
        link_preview_options: { is_disabled: true },
      });
      return sent.message_id;
    },

    async editMessage(chatId, messageId, view): Promise<EditResult> {
      try {
        await api.editMessageText(chatId, messageId, view.text, {
          parse_mode: 'HTML',
          reply_markup: toKeyboard(view),
          link_preview_options: { is_disabled: true },
        });
        return 'edited';
      } catch (err) {
        const text = description(err);
        if (text.includes('message is not modified')) return 'unchanged';
        if (
          text.includes('message to edit not found') ||
          text.includes("message can't be edited") ||
          text.includes('message_id_invalid')
        ) {
          return 'missing';
        }
        throw err;
      }
    },

    async deleteMessage(chatId, messageId) {
      await api.deleteMessage(chatId, messageId);
    },
  };
}
