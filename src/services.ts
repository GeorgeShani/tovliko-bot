import type { Env } from '@/config/env.js';
import type { Database } from '@/database/client.js';
import { AssignmentsService } from '@/modules/assignments/assignments.service.js';
import { DrawService } from '@/modules/assignments/draw.service.js';
import { PrivateSpaceService } from '@/modules/topics/private-space.service.js';
import { WishlistsService } from '@/modules/wishlists/wishlists.service.js';
import { DashboardsService } from '@/modules/dashboards/dashboards.service.js';
import type { ChatGateway } from '@/modules/dashboards/chat-gateway.js';
import { EventsService } from '@/modules/events/events.service.js';
import { InvitationsService } from '@/modules/invitations/invitations.service.js';
import { ParticipantsService } from '@/modules/participants/participants.service.js';
import { GroupsService } from '@/modules/groups/groups.service.js';
import { UsersService } from '@/modules/users/users.service.js';
import type { Logger } from '@/shared/logger.js';

/** Composition root for application services (transport-independent). */
export interface Services {
  users: UsersService;
  groups: GroupsService;
  events: EventsService;
  participants: ParticipantsService;
  assignments: AssignmentsService;
  draw: DrawService;
  wishlists: WishlistsService;
  privateSpace: PrivateSpaceService;
  invitations: InvitationsService;
  dashboards: DashboardsService;
  gateway: ChatGateway;
  botUsername: () => string;
}

export function createServices(deps: {
  db: Database;
  gateway: ChatGateway;
  env: Pick<Env, 'DEFAULT_TIMEZONE' | 'DEFAULT_CURRENCY'>;
  logger: Logger;
  botUsername: () => string;
}): Services {
  const { db, gateway, env, logger, botUsername } = deps;
  const participants = new ParticipantsService(db, gateway);
  const assignments = new AssignmentsService(db);
  return {
    users: new UsersService(db),
    groups: new GroupsService(db, {
      timezone: env.DEFAULT_TIMEZONE,
      currency: env.DEFAULT_CURRENCY,
    }),
    events: new EventsService(db, gateway),
    participants,
    assignments,
    draw: new DrawService(db),
    wishlists: new WishlistsService(db),
    privateSpace: new PrivateSpaceService(db, gateway, assignments, logger),
    invitations: new InvitationsService(db, participants),
    dashboards: new DashboardsService(db, gateway, botUsername, logger, participants),
    gateway,
    botUsername,
  };
}
