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
}

export type EditResult = 'edited' | 'unchanged' | 'missing';

export interface ChatGateway {
  isChatAdmin(chatId: number, telegramUserId: number): Promise<boolean>;
  /** True if the user is currently a member of the chat (admins included). */
  isChatMember(chatId: number, telegramUserId: number): Promise<boolean>;
  sendMessage(chatId: number, view: MessageView): Promise<number>;
  editMessage(chatId: number, messageId: number, view: MessageView): Promise<EditResult>;
  deleteMessage(chatId: number, messageId: number): Promise<void>;
}
