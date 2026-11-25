import type { ChatGateway, EditResult, MessageView } from '@/modules/dashboards/chat-gateway.js';

/** In-memory Telegram stand-in for integration tests. */
export class FakeGateway implements ChatGateway {
  admins = new Set<string>();
  members = new Set<string>();
  sent: { chatId: number; messageId: number; view: MessageView }[] = [];
  edits: { messageId: number; view: MessageView }[] = [];
  deleted: number[] = [];
  existing = new Set<number>();
  private next = 1000;

  async isChatAdmin(chatId: number, userId: number) {
    return this.admins.has(`${chatId}:${userId}`);
  }
  async isChatMember(chatId: number, userId: number) {
    const key = `${chatId}:${userId}`;
    return this.members.has(key) || this.admins.has(key);
  }
  /** Messages that fail to send (e.g. user blocked the bot). */
  failSendTo = new Set<number>();
  async sendMessage(chatId: number, view: MessageView) {
    if (this.failSendTo.has(chatId)) throw new Error('blocked');
    const messageId = this.next++;
    this.sent.push({ chatId, messageId, view });
    this.existing.add(messageId);
    return messageId;
  }
  async editMessage(_c: number, messageId: number, view: MessageView): Promise<EditResult> {
    if (!this.existing.has(messageId)) return 'missing';
    this.edits.push({ messageId, view });
    return 'edited';
  }
  async deleteMessage(_c: number, messageId: number) {
    this.existing.delete(messageId);
    this.deleted.push(messageId);
  }
}
