import { describe, expect, it } from 'vitest';
import {
  DrawGenerationError,
  generateAssignments,
  shuffle,
  validateAssignments,
  type Pairing,
} from '@/modules/assignments/assignment-generator.js';

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

/** Deterministic pseudo-random source so failures are reproducible. */
function seeded(seed: number) {
  let state = seed;
  return (max: number) => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state % max;
  };
}

describe('generateAssignments', () => {
  it('rejects fewer than three or duplicate participants', () => {
    expect(() => generateAssignments(ids(2))).toThrow(DrawGenerationError);
    expect(() => generateAssignments([])).toThrow(DrawGenerationError);
    expect(() => generateAssignments(['a', 'b', 'a', 'c'])).toThrow(/unique/);
  });

  it('satisfies every guarantee for many sizes and random seeds', () => {
    for (let n = 3; n <= 40; n++) {
      for (let seed = 1; seed <= 25; seed++) {
        const people = ids(n);
        const pairings = generateAssignments(people, seeded(seed * 7919 + n));

        const givers = new Set(pairings.map((p) => p.giverId));
        const receivers = new Set(pairings.map((p) => p.recipientId));
        expect(givers).toEqual(new Set(people)); // everybody gives exactly once
        expect(receivers).toEqual(new Set(people)); // everybody receives exactly once
        expect(pairings.every((p) => p.giverId !== p.recipientId)).toBe(true);

        const map = new Map(pairings.map((p) => [p.giverId, p.recipientId]));
        expect(pairings.every((p) => map.get(p.recipientId) !== p.giverId)).toBe(true); // no swaps

        // exactly one cycle covering everyone
        let current = people[0]!;
        const seen = new Set<string>();
        while (!seen.has(current)) {
          seen.add(current);
          current = map.get(current)!;
        }
        expect(seen.size).toBe(n);
      }
    }
  });

  it('uses the secure RNG by default and produces varied results', () => {
    const people = ids(8);
    const results = new Set<string>();
    for (let i = 0; i < 30; i++) {
      results.add(
        generateAssignments(people)
          .map((p) => `${p.giverId}>${p.recipientId}`)
          .sort()
          .join(','),
      );
    }
    expect(results.size).toBeGreaterThan(20);
  });

  it('does not mutate its input', () => {
    const people = ids(5);
    generateAssignments(people);
    expect(people).toEqual(ids(5));
  });
});

describe('shuffle', () => {
  it('is a permutation', () => {
    const out = shuffle(ids(20));
    expect([...out].sort()).toEqual(ids(20).sort());
  });

  it('is uniform enough: every element reaches every position', () => {
    const counts = Array.from({ length: 4 }, () => new Array(4).fill(0) as number[]);
    for (let i = 0; i < 4000; i++) {
      shuffle([0, 1, 2, 3]).forEach((v, pos) => counts[v]![pos]!++);
    }
    for (const row of counts) for (const c of row) expect(c).toBeGreaterThan(800); // ~1000 expected
  });
});

describe('validateAssignments', () => {
  const people = ids(4);
  const good: Pairing[] = [
    { giverId: 'p0', recipientId: 'p1' },
    { giverId: 'p1', recipientId: 'p2' },
    { giverId: 'p2', recipientId: 'p3' },
    { giverId: 'p3', recipientId: 'p0' },
  ];

  it('accepts a single cycle', () => {
    expect(() => validateAssignments(people, good)).not.toThrow();
  });

  it('rejects self assignment', () => {
    const bad = [{ giverId: 'p0', recipientId: 'p0' }, ...good.slice(1)];
    expect(() => validateAssignments(people, bad)).toThrow();
  });

  it('rejects duplicate givers or recipients', () => {
    expect(() => validateAssignments(people, [good[0]!, good[0]!, good[2]!, good[3]!])).toThrow();
    const dupRecipient = good.map((p, i) => (i === 1 ? { ...p, recipientId: 'p1' } : p));
    expect(() => validateAssignments(people, dupRecipient)).toThrow();
  });

  it('rejects reciprocal pairs', () => {
    const swaps: Pairing[] = [
      { giverId: 'p0', recipientId: 'p1' },
      { giverId: 'p1', recipientId: 'p0' },
      { giverId: 'p2', recipientId: 'p3' },
      { giverId: 'p3', recipientId: 'p2' },
    ];
    expect(() => validateAssignments(people, swaps)).toThrow(/reciprocal/);
  });

  it('rejects multiple cycles', () => {
    const two6 = ids(6);
    const cycles: Pairing[] = [
      { giverId: 'p0', recipientId: 'p1' },
      { giverId: 'p1', recipientId: 'p2' },
      { giverId: 'p2', recipientId: 'p0' },
      { giverId: 'p3', recipientId: 'p4' },
      { giverId: 'p4', recipientId: 'p5' },
      { giverId: 'p5', recipientId: 'p3' },
    ];
    expect(() => validateAssignments(two6, cycles)).toThrow(/single cycle/);
  });

  it('rejects missing, unknown or extra participants', () => {
    expect(() => validateAssignments(people, good.slice(1))).toThrow();
    expect(() =>
      validateAssignments(people, [...good.slice(1), { giverId: 'p0', recipientId: 'ghost' }]),
    ).toThrow(/unknown/);
  });
});
