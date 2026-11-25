import {
  GatewayError,
  type ChatGateway,
  type EditResult,
  type MessageView,
  type SendOptions,
} from '@/modules/dashboards/chat-gateway.js';

/** In-memory Telegram stand-in for integration tests. */
export class FakeGateway implements ChatGateway {
  admins = new Set<string>();
  members = new Set<string>();
  sent: { chatId: number; messageId: number; view: MessageView; threadId?: number }[] = [];
  /** Set false to simulate Telegram not supporting topics in private chats. */
  topicsSupported = true;
  topicsCreated: { chatId: number; name: string; threadId: number }[] = [];
  /** Thread ids that no longer exist (the user deleted the topic). */
  deadThreads = new Set<number>();
  /** Fail the next send to a chat with this error (consumed once). */
  failNext = new Map<number, GatewayError>();
  private nextThread = 500;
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
  async createPrivateTopic(chatId: number, name: string) {
    if (!this.topicsSupported) return null;
    const threadId = this.nextThread++;
    this.topicsCreated.push({ chatId, name, threadId });
    return threadId;
  }
  async sendMessage(chatId: number, view: MessageView, options?: SendOptions) {
    const failure = this.failNext.get(chatId);
    if (failure) {
      this.failNext.delete(chatId);
      throw failure;
    }
    if (options?.threadId !== undefined && this.deadThreads.has(options.threadId)) {
      throw new GatewayError('thread_missing', 'message thread not found');
    }
    if (this.failSendTo.has(chatId))
      throw new GatewayError('blocked', 'bot was blocked by the user');
    const messageId = this.next++;
    this.sent.push({
      chatId,
      messageId,
      view,
      ...(options?.threadId !== undefined ? { threadId: options.threadId } : {}),
    });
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
