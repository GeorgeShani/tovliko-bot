/**
 * Port to Telegram used by application services. Services depend on this
 * interface only, never on grammY, so business logic stays transport-free.
 */
export interface ButtonView {
  text: string;
  url?: string;
  callbackData?: string;
}

export interface MessageView {
  /** HTML (Telegram parse mode); all user text must be escaped. */
  text: string;
  buttons: ButtonView[][];
  /** Send as plain text (no HTML parsing): used for model-written text. */
  plain?: boolean;
}

export type GatewayErrorKind = 'blocked' | 'rate_limited' | 'thread_missing' | 'other';

/** Transport failure, classified so callers never depend on grammY types. */
export class GatewayError extends Error {
  constructor(
    public readonly kind: GatewayErrorKind,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export interface SendOptions {
  /** Private-chat topic (message_thread_id) to post into. */
  threadId?: number;
}

export type EditResult = 'edited' | 'unchanged' | 'missing';

export interface ChatGateway {
  isChatAdmin(chatId: number, telegramUserId: number): Promise<boolean>;
  /** True if the user is currently a member of the chat (admins included). */
  isChatMember(chatId: number, telegramUserId: number): Promise<boolean>;
  /** Throws GatewayError on failure. */
  sendMessage(chatId: number, view: MessageView, options?: SendOptions): Promise<number>;
  /** Create a topic in a private chat. Returns null if Telegram does not support it there. */
  createPrivateTopic(chatId: number, name: string): Promise<number | null>;
  editMessage(chatId: number, messageId: number, view: MessageView): Promise<EditResult>;
  deleteMessage(chatId: number, messageId: number): Promise<void>;
}
