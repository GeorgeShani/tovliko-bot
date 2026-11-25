import { randomInt } from 'node:crypto';

/** giver -> recipient, by participant id. */
export interface Pairing {
  giverId: string;
  recipientId: string;
}

/** Returns an integer in [0, maxExclusive). Injectable for deterministic tests. */
export type RandomInt = (maxExclusive: number) => number;

const cryptoRandomInt: RandomInt = (max) => randomInt(max);

export const MIN_DRAW_PARTICIPANTS = 3;

export class DrawGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DrawGenerationError';
  }
}

/** Unbiased Fisher–Yates shuffle driven by a CSPRNG (crypto.randomInt). */
export function shuffle<T>(items: readonly T[], random: RandomInt = cryptoRandomInt): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

/**
 * MVP algorithm (PLAN.md §15): shuffle the participants, then every person
 * gives to the next one in the shuffled circle. This produces exactly one
 * cycle, so nobody gets themselves and (for 3+ people) nobody swaps with
 * someone else. It samples single-cycle assignments, not all derangements.
 */
export function generateAssignments(
  participantIds: readonly string[],
  random: RandomInt = cryptoRandomInt,
): Pairing[] {
  if (new Set(participantIds).size !== participantIds.length) {
    throw new DrawGenerationError('Participants must be unique.');
  }
  if (participantIds.length < MIN_DRAW_PARTICIPANTS) {
    throw new DrawGenerationError(`At least ${MIN_DRAW_PARTICIPANTS} participants are required.`);
  }
  const circle = shuffle(participantIds, random);
  const pairings = circle.map((giverId, i) => ({
    giverId,
    recipientId: circle[(i + 1) % circle.length]!,
  }));
  validateAssignments(participantIds, pairings);
  return pairings;
}

/**
 * Independent post-condition check, run before anything is persisted.
 * Throws if the mapping is not a single cycle over exactly these people.
 */
export function validateAssignments(
  participantIds: readonly string[],
  pairings: readonly Pairing[],
): void {
  const n = participantIds.length;
  const ids = new Set(participantIds);
  if (ids.size !== n) throw new DrawGenerationError('Participants must be unique.');
  if (pairings.length !== n) throw new DrawGenerationError('Wrong number of assignments.');

  const next = new Map<string, string>();
  const receivers = new Set<string>();
  for (const { giverId, recipientId } of pairings) {
    if (!ids.has(giverId) || !ids.has(recipientId)) {
      throw new DrawGenerationError('Assignment references an unknown participant.');
    }
    if (giverId === recipientId) throw new DrawGenerationError('Someone was assigned themselves.');
    if (next.has(giverId)) throw new DrawGenerationError('Someone gives more than one gift.');
    if (receivers.has(recipientId)) throw new DrawGenerationError('Someone receives two gifts.');
    next.set(giverId, recipientId);
    receivers.add(recipientId);
  }
  for (const [giver, recipient] of next) {
    if (next.get(recipient) === giver) throw new DrawGenerationError('Found a reciprocal pair.');
  }

  // Following the links from anyone must visit everybody exactly once.
  const start = participantIds[0]!;
  let current = start;
  let steps = 0;
  do {
    current = next.get(current)!;
    steps++;
  } while (current !== start && steps <= n);
  if (steps !== n) throw new DrawGenerationError('Assignments do not form a single cycle.');
}
