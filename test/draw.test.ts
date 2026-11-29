import { describe, it, expect } from 'vitest';
import { NoSolutionError, draw, isValid, defaultRng, type Rng } from '../src/draw.js';

/** Deterministic RNG (LCG) for reproducible tests; also exercises non-crypto path. */
function lcg(seed: number): Rng {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function emptyExclusions(n: number): Set<number>[] {
  return Array.from({ length: n }, () => new Set<number>());
}

/**
 * Assert a drawn assignment is a valid derangement respecting every exclusion.
 */
function assertValid(assignment: number[], n: number, excluded: ReadonlySet<number>[]) {
  expect(isValid(assignment, n, excluded)).toBe(true);
  // Explicit checks (don't rely on isValid alone).
  const receivers = new Set<number>();
  for (let i = 0; i < n; i++) {
    const r = assignment[i];
    expect(r, `giver ${i} has receiver out of range`).toBeGreaterThanOrEqual(0);
    expect(r, `giver ${i} has receiver out of range`).toBeLessThan(n);
    expect(r, `giver ${i} gave to self`).not.toBe(i);
    expect(excluded[i].has(r), `giver ${i} gave to excluded ${r}`).toBe(false);
    expect(receivers.has(r), `receiver ${r} has multiple givers`).toBe(false);
    receivers.add(r);
  }
  expect(receivers.size, 'every receiver is covered exactly once').toBe(n);
}

describe('draw algorithm', () => {
  it('solves a simple 4-person derangement with no exclusions', () => {
    const n = 4;
    const excluded = emptyExclusions(n);
    const { assignment } = draw(n, excluded, lcg(1));
    assertValid(assignment, n, excluded);
  });

  it('example CSV: kid can only give to jerry', () => {
    // bob=0, jerry=1, mom=2, dad=3, kid=4. kid excludes mom,dad,bob.
    const n = 5;
    const excluded = emptyExclusions(n);
    excluded[4].add(2);
    excluded[4].add(3);
    excluded[4].add(0);

    // Over many draws, kid (index 4) must always give to jerry (index 1).
    for (let t = 0; t < 300; t++) {
      const { assignment } = draw(n, excluded, defaultRng());
      expect(assignment[4], `kid gave to ${assignment[4]} (must be jerry=1)`).toBe(1);
      assertValid(assignment, n, excluded);
    }
  });

  it('example CSV variant: adding jerry to kid\'s exclusions is impossible', () => {
    const n = 5;
    const excluded = emptyExclusions(n);
    // kid now excludes everyone else → no valid recipient for kid.
    excluded[4].add(1); // jerry
    excluded[4].add(2); // mom
    excluded[4].add(3); // dad
    excluded[4].add(0); // bob
    // This is the "no recipient" case: a RangeError.
    expect(() => draw(n, excluded, defaultRng())).toThrowError(/destinataire|valid recipient/);
  });

  it('detects a globally-impossible draw (NoSolutionError) with no infinite loop', () => {
    const n = 4;
    const excluded = emptyExclusions(n);
    // 0 must give to 1; 2 must give to 1 → two givers, one receiver → impossible.
    excluded[0].add(2);
    excluded[0].add(3);
    excluded[1].add(2);
    excluded[1].add(3);
    excluded[2].add(0);
    excluded[2].add(3);
    excluded[3].add(0);
    excluded[3].add(1);

    const start = Date.now();
    let threw = false;
    try {
      draw(n, excluded, lcg(7));
    } catch (e) {
      threw = true;
      expect(e).toBeInstanceOf(NoSolutionError);
    }
    expect(threw, 'must report no solution').toBe(true);
    // No infinite loop: completes quickly even for an unsolvable graph.
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it('solves 3 participants', () => {
    const n = 3;
    const excluded = emptyExclusions(n);
    const { assignment } = draw(n, excluded, lcg(3));
    assertValid(assignment, n, excluded);
  });

  it('allows mutual gifting (A<->B) unless explicitly excluded', () => {
    const n = 2; // 2 people can only swap with each other
    const excluded = emptyExclusions(2);
    const { assignment } = draw(n, excluded, lcg(5));
    // Only possible derangement: 0->1, 1->0.
    expect(assignment[0]).toBe(1);
    expect(assignment[1]).toBe(0);
  });

  it('solves 50 participants with exclusions, and stays valid', () => {
    const n = 50;
    const excluded = emptyExclusions(n);
    // Each person excludes 3 random others (deterministic), no one excludes all.
    const rng = lcg(42);
    for (let i = 0; i < n; i++) {
      const opts = new Set<number>();
      while (opts.size < 3) {
        const j = Math.floor(rng() * n);
        if (j !== i) opts.add(j);
      }
      excluded[i] = opts;
    }
    const start = Date.now();
    const { assignment } = draw(n, excluded, lcg(9));
    const dt = Date.now() - start;
    assertValid(assignment, n, excluded);
    // 50 participants should solve well under the 5s backtracking budget.
    expect(dt).toBeLessThan(4000);
  });

  it('respects exclusions across many random draws', () => {
    // Repeatedly: random n, random sparse exclusions, verify validity.
    for (let iter = 0; iter < 200; iter++) {
      const n = 3 + Math.floor(iter % 12); // 3..14
      const excluded = emptyExclusions(n);
      const rng = lcg(1000 + iter);
      // Each person excludes 0..2 others (sparse enough that a solution usually exists).
      for (let i = 0; i < n; i++) {
        const k = Math.floor(rng() * 3);
        for (let c = 0; c < k; c++) {
          const j = Math.floor(rng() * n);
          if (j !== i) excluded[i].add(j);
        }
      }
      try {
        const { assignment } = draw(n, excluded, lcg(2000 + iter));
        assertValid(assignment, n, excluded);
      } catch (e) {
        // If genuinely unsolvable, the draw must fail — either "no recipient"
        // (RangeError) or "no full derangement" (NoSolutionError). It must never
        // silently return an invalid assignment.
        const isNoSolution = e instanceof NoSolutionError || e instanceof RangeError;
        expect(isNoSolution, `iteration ${iter}: unexpected error ${e}`).toBe(true);
      }
    }
  });

  it('uses the provided RNG (deterministic with same seed)', () => {
    const n = 6;
    const excluded = emptyExclusions(n);
    const a = draw(n, excluded, lcg(123)).assignment;
    const b = draw(n, excluded, lcg(123)).assignment;
    expect(a).toEqual(b);
  });
});

/** Does the assignment contain any reciprocal A<->B pair (a 2-cycle)? */
function hasTwoCycle(assignment: number[]): boolean {
  return assignment.some((_, i) => assignment[assignment[i]] === i);
}

/** Length of the single cycle that node `start` belongs to (a derangement is a
 *  union of disjoint cycles; a Hamiltonian draw has exactly one, of length n). */
function cycleLengthFrom(assignment: number[], start: number): number {
  const seen = new Set<number>();
  let cur = start;
  let len = 0;
  do {
    seen.add(cur);
    cur = assignment[cur];
    len++;
  } while (cur !== start);
  return len;
}

describe('global shape constraints', () => {
  it('noTwoCycles: no reciprocal A<->B pair appears', () => {
    const n = 5;
    const excluded = emptyExclusions(n);
    for (let t = 0; t < 200; t++) {
      const { assignment } = draw(n, excluded, lcg(500 + t), { noTwoCycles: true });
      assertValid(assignment, n, excluded);
      expect(hasTwoCycle(assignment), `draw ${t} has a 2-cycle`).toBe(false);
    }
  });

  it('noTwoCycles: 2 people have no solution (their only derangement is a swap)', () => {
    // 2 people can only give to each other -> a forced 2-cycle.
    const n = 2;
    expect(() => draw(n, emptyExclusions(n), lcg(1), { noTwoCycles: true }))
      .toThrowError(NoSolutionError);
  });

  it('hamiltonian: the whole draw is a single cycle visiting everyone', () => {
    const n = 5;
    const excluded = emptyExclusions(n);
    for (let t = 0; t < 200; t++) {
      const { assignment } = draw(n, excluded, lcg(700 + t), { hamiltonian: true });
      assertValid(assignment, n, excluded);
      expect(cycleLengthFrom(assignment, 0), `draw ${t} is not one cycle`).toBe(n);
    }
  });

  it('hamiltonian: respects exclusions while forcing a single cycle', () => {
    // kid=4 can only give to jerry=1 (excludes everyone else). The single
    // cycle must still route through this forced edge.
    const n = 5;
    const excluded = emptyExclusions(n);
    excluded[4].add(2);
    excluded[4].add(3);
    excluded[4].add(0);
    for (let t = 0; t < 100; t++) {
      const { assignment } = draw(n, excluded, lcg(900 + t), { hamiltonian: true });
      assertValid(assignment, n, excluded);
      expect(assignment[4]).toBe(1);
      expect(cycleLengthFrom(assignment, 0)).toBe(n);
    }
  });

  it('hamiltonian: reports no solution when a single cycle is impossible', () => {
    const n = 4;
    const excluded = emptyExclusions(n);
    // Force 0->1 and 1->0 (each excludes everyone but the other), leaving a
    // forced 2-cycle — a single 4-cycle cannot exist.
    excluded[0].add(2);
    excluded[0].add(3);
    excluded[1].add(2);
    excluded[1].add(3);
    expect(() => draw(n, excluded, lcg(2), { hamiltonian: true }))
      .toThrowError(NoSolutionError);
  });
});
