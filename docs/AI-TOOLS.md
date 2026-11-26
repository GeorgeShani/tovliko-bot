# AI tools

Tools are typed (Zod), scoped to the authenticated interaction, and delegate to application services.
Availability is a convenience; every tool also authorizes through the services. Results are minimal
and expected failures are returned as `{ error }` so the model can explain or ask.

## Participant tools (private chat)

`getMyEvents`, `getCurrentEvent`, `getEventBudget`, `getExchangeDeadline`, `getMyWishlist`,
`getMyRecipientPreferences` (after the draw, no recipient name, honours the recipient's AI opt-out),
`getMyGiftStatus`, `getGiftRecommendations`.

Proposals (need a button press): `prepareWishlistUpdate`, `prepareGiftStatusUpdate`.

## Organizer tools (only if the user organizes an active event)

Aggregate reads: `getOrganizerEventDetails`, `getParticipantCount`, `getRegistrationStatus`,
`getAggregateGiftProgress`, `getPrivateChatReadiness`. No tool can reveal who has whom.

Proposals: `prepareEventSettingsUpdate` (validated for real, previewed as old → new, bound to the
event version), `prepareRegistrationClosure`, `prepareAnnouncement`.

## Group tools

Public only, no parameters: `getPublicEventDetails`, `getPublicParticipantCount`,
`getPublicRegistrationStatus`, `getPublicExchangeDate`, `explainSecretSantaRules`. Group admins also
get `prepareEventCreation`.

## Not available to AI

Running or regenerating the draw, cancelling events, changing permissions, reading anonymous
messages, arbitrary SQL or shell. Reminder configuration is not implemented yet.

## Messaging assistant (not a tool)

Anonymous-message help is a separate, button-driven service (`MessagingAssistantService`): draft a
message from an intent, suggest questions, check a draft for identity hints, and translate on
request. It only sees the user's own conversation (last few messages) and, when writing to their
recipient, the recipient's interests if that person allowed AI. AI drafts are scrubbed of links and
@handles, and nothing is sent without the user's explicit press of "Send Anonymously".
