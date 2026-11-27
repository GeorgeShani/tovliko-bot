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
- **Logs** never contain tokens, API keys, assignments, wishlist contents or AI prompts.

## No contact between giver and recipient

Tovliko never connects a giver with their recipient. Each person only sees the name they drew
and that person's wishlist; there is no chat, topic or message channel between them.
