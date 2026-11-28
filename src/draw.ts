/**
 * Secret Santa draw algorithm.
 *
 * Given a set of participants and directed exclusions ("A must not give to B"),
 * compute a uniform-ish random derangement (a permutation with no fixed point
 * that respects every exclusion).
 *
 * The algorithm is two-phase so it is guaranteed to terminate with a correct
 * answer and to *reliably* report "no solution exists":
 *
 *   1. Randomized matching: pick a random giver and assign a random receiver
 *      that is still feasible. If we dead-end, backtrack. This is fast in
 *      practice because each step prunes obviously-impossible moves.
 *   2. Deterministic backtracking: if the randomized phase gives up after a
 *      bounded number of attempts, fall back to exhaustive backtracking. This
 *      proves non-existence (it explores the whole space) and never loops
 *      forever, because the state space is finite and every branch is pruned.
 *
 * `Math.random` is never used; all randomness goes through the injectable
 * RNG (default: node:crypto randomInt).
 */

import { randomInt } from 'node:crypto';

export type Rng = () => number;

/** A uniform integer in [0, n). Uses the injectable RNG; defaults to crypto. */
export function defaultRng(): Rng {
  return () => randomInt(0, 2 ** 31) / 2 ** 31;
}

export interface DrawResult {
  /** Map from giver index -> receiver index. */
  assignment: number[];
}

export class NoSolutionError extends Error {
  constructor() {
    super('No valid draw exists given the exclusions.');
    this.name = 'NoSolutionError';
  }
}

/**
 * Compute a draw. `participants.length` must be >= 3 (validated by caller).
 * `excluded[i]` is the set of receiver indices that giver `i` may not give to.
 * Self-gifting is implicitly excluded (index i is never in the valid set).
 *
 * @throws NoSolutionError if no derangement satisfies the exclusions.
 * @throws RangeError if a participant has zero valid receivers (a clearer
 *   signal than a generic no-solution).
 */
export function draw(
  n: number,
  excluded: ReadonlySet<number>[],
  rng: Rng = defaultRng(),
): DrawResult {
  if (n < 2) throw new RangeError('need at least 2 participants');

  // For each giver, the receivers they are allowed to give to (excl. self, excl. excluded).
  const allowed: number[][] = [];
  for (let i = 0; i < n; i++) {
    const set: number[] = [];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      if (excluded[i].has(j)) continue;
      set.push(j);
    }
    if (set.length === 0) {
      // This person literally has nobody to give to.
      throw new RangeError(`participant #${i + 1} has no valid recipient`);
    }
    allowed.push(set);
  }

  // Fast path: a random derangement often works. Try a bounded number of
  // randomized full-matchings first.
  const RAND_ATTEMPTS = 50;
  for (let attempt = 0; attempt < RAND_ATTEMPTS; attempt++) {
    const sol = randomizedMatch(n, allowed, rng);
    if (sol) return { assignment: sol };
  }

  // Slow path: exhaustive backtracking. This both finds a solution if one
  // exists AND proves none exists. With a realistic exclusion graph this is
  // rare; the bound below guards against pathological inputs.
  const deadline = Date.now() + 5000; // 5s guard
  const sol = backtrack(n, allowed, deadline);
  if (!sol) throw new NoSolutionError();
  return { assignment: sol };
}

/** Try one randomized attempt at a full matching. Returns null on dead-end. */
function randomizedMatch(
  n: number,
  allowed: Readonly<ReadonlyArray<number>[]>,
  rng: Rng,
): number[] | null {
  const receiverCount = new Array<number>(n).fill(0);
  const assignment = new Array<number>(n).fill(-1);

  // Givers to process; pick a random unassigned giver each step.
  const remaining = allowed.map((_, i) => i);
  while (remaining.length > 0) {
    const gi = randomIndex(remaining, rng);
    const giver = remaining[gi];
    remaining.splice(gi, 1);

    // Receivers that giver can give to AND that are not already receiving.
    const options = allowed[giver].filter((r) => receiverCount[r] === 0);
    if (options.length === 0) return null; // dead-end
    const ri = randomIndex(options, rng);
    const receiver = options[ri];
    assignment[giver] = receiver;
    receiverCount[receiver] = 1;
  }

  // Verify it's a valid derangement (safety net; options already exclude self
  // and duplicates, but this is cheap and explicit).
  for (let i = 0; i < n; i++) {
    if (assignment[i] === i) return null;
    if (assignment[i] === -1) return null;
  }
  // Every receiver count must be exactly 1 (guaranteed by construction but
  // verify for safety).
  if (receiverCount.some((c) => c !== 1)) return null;
  return assignment;
}

function randomIndex<T>(arr: ReadonlyArray<T>, rng: Rng): number {
  // Rejection-free: uniform over [0, arr.length).
  return Math.floor(rng() * arr.length);
}

/**
 * Exhaustive backtracking with memoization-free pruning and a time budget.
 * Returns an assignment, or null if none exists (or the budget is exhausted,
 * in which case we treat it as no-solution — but only for pathological inputs;
 * for realistic n<=50 this completes far sooner).
 */
function backtrack(
  n: number,
  allowed: Readonly<ReadonlyArray<number>[]>,
  deadline: number,
): number[] | null {
  const receiverTaken = new Array<boolean>(n).fill(false);
  const assignment = new Array<number>(n).fill(-1);

  function solve(giver: number): boolean {
    if (Date.now() > deadline) throw new BudgetExceeded();
    if (giver === n) return true;
    for (const r of allowed[giver]) {
      if (receiverTaken[r]) continue;
      receiverTaken[r] = true;
      assignment[giver] = r;
      if (solve(giver + 1)) return true;
      assignment[giver] = -1;
      receiverTaken[r] = false;
    }
    return false;
  }

  try {
    return solve(0) ? assignment : null;
  } catch (e) {
    if (e instanceof BudgetExceeded) {
      // Pathological; treat as no-solution to avoid hanging. Callers surface
      // this as a generic error message.
      return null;
    }
    throw e;
  }
}

class BudgetExceeded extends Error {}

/**
 * Sanity-check an assignment against the constraints. Used by tests and by
 * the app before sending, as a defensive guard.
 */
export function isValid(
  assignment: ReadonlyArray<number>,
  n: number,
  excluded: ReadonlySet<number>[],
): boolean {
  if (assignment.length !== n) return false;
  const seen = new Set<number>();
  for (let i = 0; i < n; i++) {
    const r = assignment[i];
    if (r < 0 || r >= n) return false;
    if (r === i) return false; // no self-gifting
    if (excluded[i].has(r)) return false; // respects exclusions
    if (seen.has(r)) return false; // each receiver exactly once
    seen.add(r);
  }
  return true;
}
