import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import {
  GatewayError,
  type ChatGateway,
  type EditResult,
  type MessageView,
} from '@/modules/dashboards/chat-gateway.js';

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

/** Map a grammY failure onto a transport-neutral GatewayError. */
export function toGatewayError(err: unknown): GatewayError {
  if (err instanceof GrammyError) {
    const text = err.description.toLowerCase();
    if (err.error_code === 403) return new GatewayError('blocked', err.description);
    if (err.error_code === 429) {
      return new GatewayError('rate_limited', err.description, err.parameters.retry_after ?? 5);
    }
    if (text.includes('message thread not found') || text.includes('topic_deleted')) {
      return new GatewayError('thread_missing', err.description);
    }
    return new GatewayError('other', err.description);
  }
  return new GatewayError('other', err instanceof Error ? err.message : String(err));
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

    async sendMessage(chatId, view, options) {
      try {
        const sent = await api.sendMessage(chatId, view.text, {
          ...(view.plain ? {} : { parse_mode: 'HTML' as const }),
          reply_markup: toKeyboard(view),
          link_preview_options: { is_disabled: true },
          ...(options?.threadId !== undefined ? { message_thread_id: options.threadId } : {}),
        });
        return sent.message_id;
      } catch (err) {
        throw toGatewayError(err);
      }
    },

    async createPrivateTopic(chatId, name) {
      try {
        const topic = await api.createForumTopic(chatId, name.slice(0, 128));
        return topic.message_thread_id;
      } catch (err) {
        // 400-class errors mean topics are not available in this chat.
        if (err instanceof GrammyError && err.error_code === 400) return null;
        throw toGatewayError(err);
      }
    },

    async editMessage(chatId, messageId, view): Promise<EditResult> {
      try {
        await api.editMessageText(chatId, messageId, view.text, {
          ...(view.plain ? {} : { parse_mode: 'HTML' as const }),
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
        throw toGatewayError(err);
      }
    },

    async deleteMessage(chatId, messageId) {
      await api.deleteMessage(chatId, messageId);
    },
  };
}
