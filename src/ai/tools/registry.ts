import type { ToolSet } from 'ai';
import type { ProfileId } from '@/ai/profiles.js';
import { eventCreationTools, organizerTools } from '@/ai/tools/organizer.js';
import { participantTools } from '@/ai/tools/participant.js';
import { publicTools } from '@/ai/tools/public.js';
import type { AiScope, ToolDeps } from '@/ai/tools/types.js';

export interface ToolSelection {
  profile: ProfileId;
  tools: ToolSet;
}

/**
 * Choose profile and tools from the *authenticated scope*. Tool availability is
 * a convenience, not a security boundary: every tool also re-checks
 * authorization through the application services.
 *
 * - group chat      -> public tools only (+ event creation for group admins)
 * - private chat    -> participant tools (+ organizer tools if they organize an event)
 */
export async function selectTools(scope: AiScope, deps: ToolDeps): Promise<ToolSelection> {
  if (scope.chatKind === 'group') {
    return {
      profile: 'PUBLIC_GROUP',
      tools: {
        ...publicTools(deps, scope),
        ...(scope.isGroupAdmin ? eventCreationTools(deps, scope) : {}),
      },
    };
  }
  const organizes = (await deps.events.listOrganizedActive(scope.userId)).length > 0;
  return {
    profile: organizes ? 'ORGANIZER' : 'GENERAL',
    tools: {
      ...participantTools(deps, scope),
      ...(organizes ? organizerTools(deps, scope) : {}),
    },
  };
}
