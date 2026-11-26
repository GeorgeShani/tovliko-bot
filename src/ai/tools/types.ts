import type { GiftAdvisorService } from '@/ai/gift-advisor/gift-advisor.service.js';
import type { PendingActionsService } from '@/ai/pending-actions/pending-actions.service.js';
import type { AssignmentsService } from '@/modules/assignments/assignments.service.js';
import type { EventsService } from '@/modules/events/events.service.js';
import type { GroupsService } from '@/modules/groups/groups.service.js';
import type { ParticipantsService } from '@/modules/participants/participants.service.js';
import type { PrivateSpaceService } from '@/modules/topics/private-space.service.js';
import type { UsersService } from '@/modules/users/users.service.js';
import type { WishlistsService } from '@/modules/wishlists/wishlists.service.js';
import { AppError } from '@/shared/errors.js';
import { AiError } from '@/ai/errors.js';

/**
 * The authenticated interaction a conversation turn runs in. Built by the
 * Telegram layer from the update, NEVER from model output; tools read identity
 * only from here.
 */
export interface AiScope {
  userId: string;
  telegramId: number;
  chatKind: 'private' | 'group';
  chatId: number;
  threadId?: number | undefined;
  /** Event implied by the interaction (event topic, or the group's active event). */
  eventId?: string | undefined;
  isGroupAdmin?: boolean | undefined;
  locale: 'en' | 'ka';
  /** Pending actions created during this turn, so the bot can show confirm buttons. */
  pendingActionIds: string[];
}

export interface ToolDeps {
  events: EventsService;
  participants: ParticipantsService;
  wishlists: WishlistsService;
  assignments: AssignmentsService;
  groups: GroupsService;
  users: UsersService;
  privateSpace: PrivateSpaceService;
  advisor: GiftAdvisorService;
  pending: PendingActionsService;
  now: () => Date;
}

/**
 * Tool results never throw into the model loop: expected failures become
 * `{ error }` so the model can explain or ask a question. Messages contain
 * only text that is safe to show to the user.
 */
export function safe<I, O>(run: (input: I) => Promise<O>) {
  return async (input: I): Promise<O | { error: string }> => {
    try {
      return await run(input);
    } catch (err) {
      if (err instanceof AppError || err instanceof AiError) {
        return { error: err instanceof AiError ? err.userMessage : err.message };
      }
      throw err;
    }
  };
}
