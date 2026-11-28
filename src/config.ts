import 'dotenv/config';
import { z } from 'zod';

/**
 * Environment configuration, validated eagerly at startup.
 *
 * All values come from process.env (or a .env file). Strings are coerced to
 * booleans / numbers, and a missing or malformed required value aborts the
 * process with an explicit message rather than failing later at runtime.
 */

// Coerce env strings ("true"/"1", "false"/"0") into booleans; anything else is
// left untouched so the downstream z.boolean() emits a clear error.
const boolSchema = z.preprocess(
  (v) => {
    if (typeof v === 'string') {
      const t = v.trim().toLowerCase();
      if (t === 'true' || t === '1') return true;
      if (t === 'false' || t === '0') return false;
    }
    return v;
  },
  z.boolean(),
);

// Coerce an env string into an integer >= min.
const intSchema = (min: number) =>
  z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() : v),
    z.coerce.number().int().min(min),
  );

const EnvSchema = z.object({
  // --- Application ---
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_URL: z.url(),
  REPO_URL: z.url(),
  TRUST_PROXY: boolSchema.default(false),
  ACCESS_PASSWORD: z.string().default(''),
  MAX_PARTICIPANTS: intSchema(2).default(50),
  DRAW_TTL_MINUTES: intSchema(1).default(30),

  // --- Rate limiting ---
  RATE_LIMIT_DRAW_PER_MIN: intSchema(1).default(10),
  RATE_LIMIT_SEND_PER_HOUR: intSchema(1).default(5),

  // --- Mail (SMTP) ---
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: boolSchema.default(false),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  MAIL_FROM_NAME: z.string().default('Secret Santa'),
  MAIL_FROM_ADDRESS: z.email(),
  MAIL_REPLY_TO: z.string().default(''),
  MAIL_DRY_RUN: boolSchema.default(false),
  // Directory holding the mail templates (subject/body.txt/.html.j2). Empty =
  // the default bundled in the image. Validated (loaded + rendered) at startup.
  MAIL_TEMPLATE_DIR: z.string().default(''),
})
  .superRefine((env, ctx) => {
    if (env.ACCESS_PASSWORD && env.ACCESS_PASSWORD.length < 6) {
      ctx.addIssue({
        code: 'custom',
        path: ['ACCESS_PASSWORD'],
        message: 'must be at least 6 characters when set',
      });
    }
    if (!env.MAIL_DRY_RUN) {
      if (!env.SMTP_HOST) {
        ctx.addIssue({
          code: 'custom',
          path: ['SMTP_HOST'],
          message: 'required unless MAIL_DRY_RUN=true',
        });
      }
      if (!env.SMTP_USER || !env.SMTP_PASS) {
        ctx.addIssue({
          code: 'custom',
          path: ['SMTP_USER'],
          message: 'SMTP_USER and SMTP_PASS required unless MAIL_DRY_RUN=true',
        });
      }
    }
  });

export type AppConfig = z.infer<typeof EnvSchema>;

/** Parse the process environment into a validated config. Throws on error. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    // Report field names only, never secret values (SMTP_PASS, ACCESS_PASSWORD).
    const lines = result.error.issues
      .map((i) => `  • ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${lines}`);
  }
  return result.data;
}

/** Format the From header, stripping CR/LF so a bad name can't inject headers. */
export function formatFrom(name: string, address: string): string {
  const safeName = name.replace(/[\r\n]+/g, '').trim() || 'Secret Santa';
  return `"${safeName}" <${address}>`;
}
