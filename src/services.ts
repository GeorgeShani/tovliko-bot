import type { Env } from '@/config/env.js';
import type { Database } from '@/database/client.js';
import { DashboardsService } from '@/modules/dashboards/dashboards.service.js';
import type { ChatGateway } from '@/modules/dashboards/chat-gateway.js';
import { EventsService } from '@/modules/events/events.service.js';
import { GroupsService } from '@/modules/groups/groups.service.js';
import { UsersService } from '@/modules/users/users.service.js';
import type { Logger } from '@/shared/logger.js';

/** Composition root for application services (transport-independent). */
export interface Services {
  users: UsersService;
  groups: GroupsService;
  events: EventsService;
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
  return {
    users: new UsersService(db),
    groups: new GroupsService(db, {
      timezone: env.DEFAULT_TIMEZONE,
      currency: env.DEFAULT_CURRENCY,
    }),
    events: new EventsService(db, gateway),
    dashboards: new DashboardsService(db, gateway, botUsername, logger),
    gateway,
    botUsername,
  };
}
