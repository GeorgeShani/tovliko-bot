export const EVENT_STATUSES = [
  'DRAFT',
  'REGISTRATION_OPEN',
  'REGISTRATION_CLOSED',
  'DRAW_COMPLETED',
  'COMPLETED',
  'CANCELLED',
  'ARCHIVED',
] as const;

export type EventStatus = (typeof EVENT_STATUSES)[number];

/** Allowed transitions (PLAN.md §36). */
const TRANSITIONS: Record<EventStatus, readonly EventStatus[]> = {
  DRAFT: ['REGISTRATION_OPEN', 'CANCELLED'],
  REGISTRATION_OPEN: ['REGISTRATION_CLOSED', 'CANCELLED'],
  REGISTRATION_CLOSED: ['REGISTRATION_OPEN', 'DRAW_COMPLETED', 'CANCELLED'],
  DRAW_COMPLETED: ['COMPLETED', 'CANCELLED'],
  COMPLETED: ['ARCHIVED'],
  CANCELLED: ['ARCHIVED'],
  ARCHIVED: [],
};

export function canTransition(from: EventStatus, to: EventStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Statuses in which a group may not start another event. */
export const FINAL_STATUSES: readonly EventStatus[] = ['COMPLETED', 'CANCELLED', 'ARCHIVED'];

export function isActiveStatus(status: EventStatus): boolean {
  return !FINAL_STATUSES.includes(status);
}

/** Settings may be edited until the draw happens. */
export function isEditableStatus(status: EventStatus): boolean {
  return status === 'DRAFT' || status === 'REGISTRATION_OPEN' || status === 'REGISTRATION_CLOSED';
}

/**
 * Transitions an organizer may request directly in Milestone 2. The draw
 * (DRAW_COMPLETED) is performed only by the draw service, completion and
 * archiving come with later milestones.
 */
export type OrganizerTransitionTarget =
  'REGISTRATION_OPEN' | 'REGISTRATION_CLOSED' | 'CANCELLED' | 'COMPLETED';
