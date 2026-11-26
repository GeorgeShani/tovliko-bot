import { randomInt } from 'node:crypto';
import {
  DrawGenerationError,
  MIN_DRAW_PARTICIPANTS,
  shuffle,
  type Pairing,
  type RandomInt,
} from '@/modules/assignments/assignment-generator.js';

/** "giver must not give to recipient" (participant ids). */
export interface ForbiddenPair {
  giverId: string;
  recipientId: string;
}

/** Why no valid draw exists, in terms the organizer can act on. */
export class DrawImpossibleError extends DrawGenerationError {
  constructor(
    message: string,
    /** Participants who have nobody left to give to (or receive from), if that is the cause. */
    readonly blockedParticipantIds: readonly string[] = [],
  ) {
    super(message);
    this.name = 'DrawImpossibleError';
  }
}

export interface ConstrainedOptions {
  random?: RandomInt;
  /** Search budget (visited nodes) for each phase; keeps worst cases bounded. */
  maxSteps?: number;
}

const cryptoRandomInt: RandomInt = (max) => randomInt(max);
const key = (g: string, r: string) => `${g}\u0000${r}`;

/**
 * Advanced draw (PLAN.md §15): a random assignment that respects exclusions
 * (couples, families, last year's recipients, custom rules).
 *
 * Hard rules: nobody gives to themselves, nobody gives to someone they are
 * excluded from, no reciprocal pairs (A→B and B→A) for 3+ people.
 *
 * 1. Bipartite matching (augmenting paths, randomized order) proves
 *    feasibility of the relaxed problem and explains impossibility.
 * 2. Prefer one single gift cycle (as in the MVP draw), found by randomized
 *    depth-first search with a step budget.
 * 3. Otherwise accept several cycles (still no reciprocal pairs).
 * Nothing is returned unless it passes `validateConstrained`.
 */
export function generateConstrainedAssignments(
  participantIds: readonly string[],
  forbidden: readonly ForbiddenPair[],
  options: ConstrainedOptions = {},
): { pairings: Pairing[]; singleCycle: boolean } {
  const random = options.random ?? cryptoRandomInt;
  const maxSteps = options.maxSteps ?? 200_000;
  const ids = [...participantIds];
  if (new Set(ids).size !== ids.length)
    throw new DrawGenerationError('Participants must be unique.');
  if (ids.length < MIN_DRAW_PARTICIPANTS) {
    throw new DrawGenerationError(`At least ${MIN_DRAW_PARTICIPANTS} participants are required.`);
  }

  const banned = new Set(forbidden.map((f) => key(f.giverId, f.recipientId)));
  const allowed = (g: string, r: string) => g !== r && !banned.has(key(g, r));
  const options_ = new Map(ids.map((g) => [g, ids.filter((r) => allowed(g, r))]));

  // Quick, explainable dead ends.
  const noRecipient = ids.filter((g) => options_.get(g)!.length === 0);
  const noGiver = ids.filter((r) => !ids.some((g) => allowed(g, r)));
  if (noRecipient.length || noGiver.length) {
    throw new DrawImpossibleError(
      'Some participants have nobody they are allowed to give to or receive from.',
      [...new Set([...noRecipient, ...noGiver])],
    );
  }
  if (!perfectMatchingExists(ids, options_, random)) {
    throw new DrawImpossibleError('The exclusions leave no way to give everyone a recipient.');
  }

  const cycle = findSingleCycle(ids, allowed, random, maxSteps);
  if (cycle) {
    validateConstrained(ids, cycle, forbidden, { singleCycle: true });
    return { pairings: cycle, singleCycle: true };
  }
  const multi = findDerangement(ids, options_, random, maxSteps);
  if (!multi) {
    throw new DrawImpossibleError(
      'The exclusions are too strict: no draw without two people swapping gifts exists.',
    );
  }
  validateConstrained(ids, multi, forbidden, { singleCycle: false });
  return { pairings: multi, singleCycle: false };
}

/** Kuhn's augmenting-path algorithm; random order only affects speed, not the answer. */
function perfectMatchingExists(
  ids: readonly string[],
  options: Map<string, string[]>,
  random: RandomInt,
): boolean {
  const owner = new Map<string, string>(); // recipient -> giver
  const tryAssign = (g: string, seen: Set<string>): boolean => {
    for (const r of options.get(g)!) {
      if (seen.has(r)) continue;
      seen.add(r);
      const current = owner.get(r);
      if (current === undefined || tryAssign(current, seen)) {
        owner.set(r, g);
        return true;
      }
    }
    return false;
  };
  for (const g of shuffle(ids, random)) if (!tryAssign(g, new Set())) return false;
  return true;
}

/** Randomized DFS for a Hamiltonian cycle in the "may give to" graph. */
function findSingleCycle(
  ids: readonly string[],
  allowed: (g: string, r: string) => boolean,
  random: RandomInt,
  maxSteps: number,
): Pairing[] | null {
  const n = ids.length;
  const start = ids[random(n)]!;
  const path = [start];
  const used = new Set([start]);
  let steps = 0;

  const extend = (): boolean => {
    if (++steps > maxSteps) return false;
    const last = path[path.length - 1]!;
    if (path.length === n) return allowed(last, start);
    // Most-constrained-first with random tie-break keeps the search short.
    const next = shuffle(
      ids.filter((r) => !used.has(r) && allowed(last, r)),
      random,
    ).sort((a, b) => degree(a) - degree(b));
    for (const r of next) {
      path.push(r);
      used.add(r);
      if (extend()) return true;
      path.pop();
      used.delete(r);
      if (steps > maxSteps) return false;
    }
    return false;
  };
  const degree = (r: string) => ids.filter((x) => !used.has(x) && allowed(r, x)).length;

  if (!extend()) return null;
  return path.map((giverId, i) => ({ giverId, recipientId: path[(i + 1) % n]! }));
}

/** Randomized backtracking over givers (fewest options first), no reciprocal pairs. */
function findDerangement(
  ids: readonly string[],
  options: Map<string, string[]>,
  random: RandomInt,
  maxSteps: number,
): Pairing[] | null {
  const next = new Map<string, string>();
  const taken = new Set<string>();
  let steps = 0;

  const candidates = (g: string) =>
    options.get(g)!.filter((r) => !taken.has(r) && next.get(r) !== g);

  const assign = (): boolean => {
    if (++steps > maxSteps) return false;
    if (next.size === ids.length) return true;
    let giver: string | undefined;
    let best: string[] = [];
    for (const g of shuffle(ids, random)) {
      if (next.has(g)) continue;
      const c = candidates(g);
      if (c.length === 0) return false; // dead end: backtrack
      if (giver === undefined || c.length < best.length) {
        giver = g;
        best = c;
      }
    }
    for (const r of shuffle(best, random)) {
      next.set(giver!, r);
      taken.add(r);
      if (assign()) return true;
      next.delete(giver!);
      taken.delete(r);
      if (steps > maxSteps) return false;
    }
    return false;
  };

  if (!assign()) return null;
  return ids.map((giverId) => ({ giverId, recipientId: next.get(giverId)! }));
}

/** Independent post-condition check for constrained draws. */
export function validateConstrained(
  participantIds: readonly string[],
  pairings: readonly Pairing[],
  forbidden: readonly ForbiddenPair[],
  options: { singleCycle: boolean },
): void {
  const n = participantIds.length;
  const ids = new Set(participantIds);
  if (ids.size !== n) throw new DrawGenerationError('Participants must be unique.');
  if (pairings.length !== n) throw new DrawGenerationError('Wrong number of assignments.');
  const banned = new Set(forbidden.map((f) => key(f.giverId, f.recipientId)));
  const next = new Map<string, string>();
  const receivers = new Set<string>();
  for (const { giverId, recipientId } of pairings) {
    if (!ids.has(giverId) || !ids.has(recipientId)) {
      throw new DrawGenerationError('Assignment references an unknown participant.');
    }
    if (giverId === recipientId) throw new DrawGenerationError('Someone was assigned themselves.');
    if (banned.has(key(giverId, recipientId))) {
      throw new DrawGenerationError('An exclusion was violated.');
    }
    if (next.has(giverId)) throw new DrawGenerationError('Someone gives more than one gift.');
    if (receivers.has(recipientId)) throw new DrawGenerationError('Someone receives two gifts.');
    next.set(giverId, recipientId);
    receivers.add(recipientId);
  }
  for (const [giver, recipient] of next) {
    if (next.get(recipient) === giver) throw new DrawGenerationError('Found a reciprocal pair.');
  }
  if (options.singleCycle) {
    const start = participantIds[0]!;
    let current = start;
    let steps = 0;
    do {
      current = next.get(current)!;
      steps++;
    } while (current !== start && steps <= n);
    if (steps !== n) throw new DrawGenerationError('Assignments do not form a single cycle.');
  }
}
