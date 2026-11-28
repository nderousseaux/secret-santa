import { loadConfig, type AppConfig } from '../src/config.js';

/**
 * Build a fully-specified test config. Defaults are safe: dry-run mail, no
 * access password, localhost origin (so injected requests can send a matching
 * Origin header).
 */
export function testEnv(
  overrides: Record<string, string> = {},
): AppConfig {
  return loadConfig({
    PORT: '3000',
    PUBLIC_URL: 'http://localhost:3000',
    REPO_URL: 'http://repo.test',
    TRUST_PROXY: 'false',
    ACCESS_PASSWORD: '',
    MAX_PARTICIPANTS: '50',
    DRAW_TTL_MINUTES: '30',
    RATE_LIMIT_DRAW_PER_MIN: '10',
    RATE_LIMIT_SEND_PER_HOUR: '5',
    SMTP_HOST: 'smtp.test',
    SMTP_PORT: '587',
    SMTP_SECURE: 'false',
    SMTP_USER: 'u',
    SMTP_PASS: 'p',
    MAIL_FROM_NAME: 'Secret Santa',
    MAIL_FROM_ADDRESS: 'santa@test.dev',
    MAIL_REPLY_TO: 'santa@test.dev',
    MAIL_DRY_RUN: 'true',
    ...overrides,
  });
}

export interface DrawRequestBody {
  event: { name: string; budget: string };
  participants: { name: string; email: string }[];
  exclusions: Record<string, string[]>;
  website: string;
}

/** A valid draw request body for the example CSV (kid → jerry only). */
export function exampleDrawRequest(): DrawRequestBody {
  return {
    event: { name: 'Noël Test', budget: '20 €' },
    participants: [
      { name: 'bob', email: 'bob@home.net' },
      { name: 'jerry', email: 'jerry@aol.com' },
      { name: 'mom', email: 'mom@hotmail.org' },
      { name: 'dad', email: 'dad@dad.org' },
      { name: 'kid', email: 'kid@kid.com' },
    ],
    exclusions: {
      'kid@kid.com': ['mom@hotmail.org', 'dad@dad.org', 'bob@home.net'],
    },
    website: '',
  };
}

export interface ResultRow {
  giver: string;
  giverEmail: string;
  receiver: string;
  receiverEmail: string;
}

/** The Origin header that matches the test PUBLIC_URL. */
export const ORIGINS = { origin: 'http://localhost:3000' };
