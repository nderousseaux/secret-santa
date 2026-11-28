/**
 * Shared domain model: participants, exclusions, and the normalization /
 * validation helpers used by both the CSV importer and the draw API.
 *
 * Email is the canonical identity key (compared case-insensitively, trimmed).
 * Names are display-only.
 */

/** Pragmatic email validator (not full RFC 5322 — see README). */
export const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function isEmail(value: string): boolean {
  return EMAIL_RE.test(value);
}

/** Normalize an email to its canonical key: trim + lowercase. */
export function normEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface Participant {
  name: string;
  email: string; // canonical: trimmed, lowercase
}

/**
 * A directed exclusion graph keyed by canonical email.
 * `exclusions.get(a)` = set of canonical emails that `a` must NOT give to.
 */
export type ExclusionGraph = Map<string, Set<string>>;

export interface DrawInput {
  name: string; // event name
  budget: string; // free text
  participants: Participant[]; // emails already canonical
  exclusions: ExclusionGraph; // keys/values are canonical emails
}

/**
 * Turn an email-keyed exclusion graph into index-keyed sets for the draw
 * algorithm. Self-exclusion is implicit and added by the draw itself.
 */
export function buildIndexExclusions(
  participants: Participant[],
  exclusions: ExclusionGraph,
): ReadonlySet<number>[] {
  const emailToIndex = new Map<string, number>();
  participants.forEach((p, i) => emailToIndex.set(p.email, i));

  const excluded: Set<number>[] = participants.map(() => new Set<number>());
  for (const [giver, recipients] of exclusions) {
    const gi = emailToIndex.get(giver);
    if (gi === undefined) continue; // giver not in the list (should not happen)
    for (const rcpt of recipients) {
      const ri = emailToIndex.get(rcpt);
      if (ri === undefined) continue;
      excluded[gi].add(ri);
    }
  }
  return excluded;
}

/**
 * Validate a set of participants. Returns a list of human-readable errors
 * (empty = valid). Applies the minimum/max participant bounds and email
 * checks. Caller enforces MAX_PARTICIPANTS via the `max` arg.
 */
export function validateParticipants(
  participants: Participant[],
  max: number,
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();

  if (participants.length < 3) {
    errors.push('At least 3 participants are required.');
  }
  if (participants.length > max) {
    errors.push(`Too many participants (max ${max}).`);
  }

  for (let i = 0; i < participants.length; i++) {
    const p = participants[i];
    if (!p.name.trim()) {
      errors.push(`Participant #${i + 1} has no name.`);
    }
    if (!isEmail(p.email)) {
      errors.push(`Participant #${i + 1}: invalid email "${p.email}".`);
      continue;
    }
    if (seen.has(p.email)) {
      errors.push(`Duplicate email "${p.email}".`);
    }
    seen.add(p.email);
  }

  return errors;
}
