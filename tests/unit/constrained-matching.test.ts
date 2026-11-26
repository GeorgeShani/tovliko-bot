import { describe, expect, it } from 'vitest';
import {
  DrawImpossibleError,
  generateConstrainedAssignments,
  validateConstrained,
  type ForbiddenPair,
} from '@/modules/assignments/constrained-matching.js';
import { DrawGenerationError } from '@/modules/assignments/assignment-generator.js';

const people = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
const both = (a: string, b: string): ForbiddenPair[] => [
  { giverId: a, recipientId: b },
  { giverId: b, recipientId: a },
];

function check(ids: string[], forbidden: ForbiddenPair[]) {
  const result = generateConstrainedAssignments(ids, forbidden);
  validateConstrained(ids, result.pairings, forbidden, { singleCycle: result.singleCycle });
  return result;
}

describe('constrained matching', () => {
  it('respects couple exclusions and still forms one cycle when possible', () => {
    const ids = people(6);
    const forbidden = [...both('p0', 'p1'), ...both('p2', 'p3'), ...both('p4', 'p5')];
    for (let i = 0; i < 200; i++) {
      const { pairings, singleCycle } = check(ids, forbidden);
      expect(singleCycle).toBe(true);
      for (const f of forbidden) {
        expect(pairings).not.toContainEqual(f);
      }
    }
  });

  it('uses every allowed recipient over many draws (randomized)', () => {
    const ids = people(5);
    const forbidden = both('p0', 'p1');
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) {
      for (const p of check(ids, forbidden).pairings) seen.add(`${p.giverId}>${p.recipientId}`);
    }
    // p0 may give to p2, p3, p4 and each of those must show up.
    for (const r of ['p2', 'p3', 'p4']) expect(seen.has(`p0>${r}`)).toBe(true);
    expect(seen.has('p0>p1')).toBe(false);
  });

  it('explains who is blocked when someone has no allowed recipient', () => {
    const ids = people(4);
    const forbidden = ['p1', 'p2', 'p3'].map((r) => ({ giverId: 'p0', recipientId: r }));
    try {
      generateConstrainedAssignments(ids, forbidden);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DrawImpossibleError);
      expect((err as DrawImpossibleError).blockedParticipantIds).toContain('p0');
    }
  });

  it('detects matchings that are impossible even though everyone has options', () => {
    // p0 and p1 may only give to p2: two givers, one recipient.
    const ids = people(4);
    const forbidden: ForbiddenPair[] = [
      { giverId: 'p0', recipientId: 'p1' },
      { giverId: 'p0', recipientId: 'p3' },
      { giverId: 'p1', recipientId: 'p0' },
      { giverId: 'p1', recipientId: 'p3' },
    ];
    expect(() => generateConstrainedAssignments(ids, forbidden)).toThrow(DrawImpossibleError);
  });

  it('rejects configurations that only allow swaps', () => {
    // Two couples who may only give to each other's partner: only swaps remain… plus cross options.
    const ids = people(3);
    const forbidden: ForbiddenPair[] = [
      { giverId: 'p0', recipientId: 'p1' },
      { giverId: 'p1', recipientId: 'p0' },
    ];
    // p0 -> p2, p1 -> p2 needed: impossible.
    expect(() => generateConstrainedAssignments(ids, forbidden)).toThrow(DrawImpossibleError);
  });

  it('falls back to several cycles when no single cycle exists', () => {
    // Two groups of three that may only give within their own group.
    const ids = people(6);
    const a = ['p0', 'p1', 'p2'];
    const b = ['p3', 'p4', 'p5'];
    const forbidden: ForbiddenPair[] = [];
    for (const x of a) for (const y of b) forbidden.push(...both(x, y));
    const { pairings, singleCycle } = check(ids, forbidden);
    expect(singleCycle).toBe(false);
    for (const p of pairings) {
      expect(a.includes(p.giverId)).toBe(a.includes(p.recipientId));
    }
  });

  it('handles larger groups quickly', () => {
    const ids = people(60);
    const forbidden: ForbiddenPair[] = [];
    for (let i = 0; i < 60; i += 2) forbidden.push(...both(`p${i}`, `p${i + 1}`));
    const started = Date.now();
    check(ids, forbidden);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('validation catches violated exclusions', () => {
    expect(() =>
      validateConstrained(
        ['a', 'b', 'c'],
        [
          { giverId: 'a', recipientId: 'b' },
          { giverId: 'b', recipientId: 'c' },
          { giverId: 'c', recipientId: 'a' },
        ],
        [{ giverId: 'a', recipientId: 'b' }],
        { singleCycle: true },
      ),
    ).toThrow(DrawGenerationError);
  });
});
