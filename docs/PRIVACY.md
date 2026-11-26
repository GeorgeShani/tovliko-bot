# Privacy

- **Optional AI.** AI features need the user's consent (`/privacy`, `/settings`) and can be turned
  off at any time. Without AI everything else works.
- **What AI sees:** the user's messages, event budget/dates, and, when needed for the task,
  wishlist details. Never names, usernames, Telegram ids, or the assignment mapping.
- **Recipients' wishlists** reach the model only if the recipient also allowed AI.
- **Retention:** AI chat history is plain text, kept up to `AI_CONVERSATION_RETENTION_DAYS`, cleared
  by `/reset_ai`. Usage records (tokens, cost, model; no content) are kept for limits and billing
  checks.
- **Assignments** are stored in the database and are readable only per person through the
  application. Infrastructure administrators with database access can technically see them; this is
  not zero-knowledge secrecy.
- **Logs** never contain tokens, API keys, assignments, anonymous message contents or AI prompts.

## Anonymous messages

- Messages are recreated by the bot in the recipient's private chat: never forwarded, so no name,
  username or Telegram id travels with them.
- Before sending, the sender sees advisory warnings (own name, handle, e-mail, phone, links,
  "it's me"). Warnings cannot guarantee anonymity: style and context can still give someone away.
- Recipients can block, unblock and report. Organizers learn only that a report happened, never who
  sent the message. Repeated reports pause a sender's messaging in that event.
- Translation happens only when the sender or the recipient asks for it.
- Contents are deleted after `ANONYMOUS_MESSAGE_RETENTION_DAYS` (default 90). The database still
  links a message to its sender while it exists; infrastructure administrators could see that.
