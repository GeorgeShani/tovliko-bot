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
messages, arbitrary SQL or shell. Reminder configuration and anonymous-message drafting are not
implemented yet.
