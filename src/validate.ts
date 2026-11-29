import { z } from 'zod';
import type {
  DrawInput,
  ExclusionGraph,
  Participant,
} from './model.js';
import { isEmail, normEmail } from './model.js';
import type { DrawResult } from './draw.js';

/**
 * HTTP request validation and the construction of a DrawInput from a
 * client-submitted draw request. The client is never trusted: everything is
 * re-validated and re-normalized here.
 */

// The honeypot field. It is hidden from humans and never read by our UI, but
// filled by bots. Presence of content => treat the request as bot traffic.
export const HONEYPOT_FIELD = 'website';

const participantIn = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.string().trim().min(3).max(254),
});

export const DrawRequestSchema = z.object({
  event: z.object({
    name: z.string().trim().min(1).max(120),
    budget: z.string().trim().min(1).max(60),
  }),
  participants: z.array(participantIn).min(1, 'participants required').max(500),
  // giver email -> array of excluded receiver emails
  exclusions: z.record(z.string(), z.array(z.string())).default({}),
  // Optional global shape constraints (both off by default — existing clients
  // keep working unchanged).
  noTwoCycles: z.boolean().default(false),
  hamiltonian: z.boolean().default(false),
  // Honeypot: must be present-and-empty for a human.
  [HONEYPOT_FIELD]: z.string().default(''),
});

export type DrawRequest = z.infer<typeof DrawRequestSchema>;

/** A stored draw, kept in memory until it is used or expires. */
export interface StoredDraw {
  event: { name: string; budget: string };
  participants: Participant[]; // emails canonical
  exclusions: ExclusionGraph; // canonical email keys/values
  assignment: number[]; // giver index -> receiver index
  /** Emails that have already been mailed successfully (for retries / cleanup). */
  sentOk: Set<string>;
}

export type BuildResult =
  | { ok: true; draw: StoredDraw }
  | { ok: false; status: 400 | 409; message: string };

/**
 * Build a DrawInput from a validated request, or return a precise error.
 * Applies the participant bounds (min 3, max `maxParticipants`), email
 * validity/uniqueness, and exclusion referential integrity.
 */
export function buildDrawInput(
  req: DrawRequest,
  maxParticipants: number,
): { input: DrawInput } | { error: string } {
  // Normalize participants (trim + lowercase emails).
  const participants: Participant[] = req.participants.map((p) => ({
    name: p.name.trim(),
    email: normEmail(p.email),
  }));

  // Participant-level checks.
  if (participants.length < 3) {
    return { error: 'Au moins 3 participants sont requis.' };
  }
  if (participants.length > maxParticipants) {
    return { error: `Trop de participants (maximum ${maxParticipants}).` };
  }
  const seen = new Set<string>();
  for (const p of participants) {
    if (!isEmail(p.email)) {
      return { error: `Adresse e-mail invalide : « ${p.email} ».` };
    }
    if (seen.has(p.email)) {
      return { error: `Adresse e-mail en double : « ${p.email} ».` };
    }
    seen.add(p.email);
  }

  // Build + validate the exclusion graph. Every exclusion must reference a
  // known participant (both the giver and the excluded receiver).
  const exclusions: ExclusionGraph = new Map();
  for (const [giverRaw, rcpts] of Object.entries(req.exclusions)) {
    const giver = normEmail(giverRaw);
    if (!seen.has(giver)) continue; // ignore unknown giver (defensive)
    if (rcpts.length === 0) continue;
    const set = new Set<string>();
    for (const rcptRaw of rcpts) {
      const rcpt = normEmail(rcptRaw);
      if (rcpt === giver) continue; // self is implicit, ignore
      if (!isEmail(rcptRaw)) {
        return { error: `Exclusion invalide : « ${rcptRaw} » n'est pas une adresse e-mail.` };
      }
      if (!seen.has(rcpt)) {
        return { error: `L'exclusion de « ${rcptRaw} » référence une personne inconnue.` };
      }
      set.add(rcpt);
    }
    if (set.size > 0) exclusions.set(giver, set);
  }

  return {
    input: {
      name: req.event.name.trim(),
      budget: req.event.budget.trim(),
      participants,
      exclusions,
    },
  };
}

/** Wrap a computed draw result into the stored form. */
export function toStoredDraw(
  input: DrawInput,
  result: DrawResult,
): StoredDraw {
  return {
    event: { name: input.name, budget: input.budget },
    participants: input.participants,
    exclusions: input.exclusions,
    assignment: result.assignment,
    sentOk: new Set<string>(),
  };
}
