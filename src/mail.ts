import nodemailer, { type SendMailOptions, type Transporter } from 'nodemailer';
import type { AppConfig } from './config.js';
import { formatFrom } from './config.js';
import { escapeHtml, sanitizeHeader } from './security.js';

/**
 * Mail delivery.
 *
 * One mail per participant, via nodemailer. Content is minimal and in
 * French: event name, budget, and the name of the person to give to. Nothing
 * else — no full list, no site link, no tracking. Both plain-text and a simple
 * HTML version are sent.
 *
 * Every user-supplied string is escaped before it reaches the HTML body and
 * CR/LF are stripped before it reaches any mail header (subject, From, To),
 * which blocks header injection.
 *
 * `MAIL_DRY_RUN=true` never connects to SMTP: it only logs a short line for
 * each recipient (no draw content).
 */

export interface MailMessage {
  toEmail: string;
  toName: string;
  recipientName: string; // the person to give to (the draw result)
  eventName: string;
  budget: string;
}

export interface MailOutcome {
  toEmail: string;
  ok: boolean;
  /** Short, safe reason for failure. Never contains the draw content. */
  reason?: string;
}

export type MailLogger = (msg: string) => void;

const SUBJECT_PREFIX = '🎅 Secret Santa';

function buildSubject(eventName: string): string {
  return `${SUBJECT_PREFIX} « ${sanitizeHeader(eventName)} » : ton tirage`;
}

function buildText(m: MailMessage): string {
  return [
    `Bonjour ${sanitizeHeader(m.toName)},`,
    '',
    `Résultat du Secret Santa « ${sanitizeHeader(m.eventName)} » :`,
    '',
    `Offrez un cadeau (budget ${sanitizeHeader(m.budget)}) à :`,
    '',
    `   ${sanitizeHeader(m.recipientName)}`,
    '',
    'Bonne chasse au cadeau ! 🎁',
  ].join('\n');
}

function buildHtml(m: MailMessage): string {
  const event = escapeHtml(m.eventName);
  const to = escapeHtml(m.toName);
  const budget = escapeHtml(m.budget);
  const recipient = escapeHtml(m.recipientName);
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif;
         color: #2b2b2b; line-height: 1.6; margin: 0; }
  .wrap { max-width: 480px; margin: 0 auto; padding: 24px 20px; }
  h1 { font-size: 20px; font-weight: 600; margin: 0 0 8px; }
  .muted { color: #6b6b6b; font-size: 14px; }
  .card { border: 1px solid #e6e6e6; border-radius: 12px; padding: 18px;
          margin: 16px 0; background: #fbf7f2; }
  .who { font-size: 22px; font-weight: 700; }
  .budget { color: #6b6b6b; font-size: 14px; }
</style>
</head>
<body>
  <div class="wrap">
    <h1>${SUBJECT_PREFIX} « ${event} »</h1>
    <p>Bonjour <strong>${to}</strong>,</p>
    <p>Voici votre tirage :</p>
    <div class="card">
      <div class="who">${recipient}</div>
      <div class="budget">Budget : ${budget}</div>
    </div>
    <p class="muted">Bonne chasse au cadeau&nbsp;! 🎁</p>
  </div>
</body>
</html>`;
}

/**
 * Build a nodemailer `Mail.Options`-compatible payload for one recipient.
 * Exported for tests so the escaping/headers can be asserted directly.
 */
export function buildMailOptions(
  m: MailMessage,
  cfg: AppConfig,
): SendMailOptions {
  const from = formatFrom(cfg.MAIL_FROM_NAME, cfg.MAIL_FROM_ADDRESS);
  const opts: SendMailOptions = {
    from,
    to: `${sanitizeHeader(m.toName)} <${sanitizeHeader(m.toEmail)}>`,
    subject: buildSubject(m.eventName),
    text: buildText(m),
    html: buildHtml(m),
  };
  if (cfg.MAIL_REPLY_TO) {
    opts.replyTo = sanitizeHeader(cfg.MAIL_REPLY_TO);
  }
  return opts;
}

/**
 * Send one mail. Returns an outcome; never throws (SMTP errors are captured).
 * In dry-run mode it only logs a short line and returns ok:true.
 */
export async function sendOne(
  m: MailMessage,
  transport: Transporter | null,
  cfg: AppConfig,
  log: MailLogger,
): Promise<MailOutcome> {
  if (cfg.MAIL_DRY_RUN || transport === null) {
    // Dry run: log recipient only, never the draw content.
    log(`mail simulé pour ${m.toEmail}`);
    return { toEmail: m.toEmail, ok: true };
  }

  try {
    const info = await transport.sendMail(buildMailOptions(m, cfg));
    log(`mail envoyé vers ${m.toEmail} (id=${info.messageId})`);
    return { toEmail: m.toEmail, ok: true };
  } catch (err) {
    // Capture a short reason; never include the draw content.
    const reason = err instanceof Error ? err.message : 'SMTP error';
    log(`mail en échec vers ${m.toEmail} (${reason})`);
    return { toEmail: m.toEmail, ok: false, reason: shorten(reason) };
  }
}

/**
 * Send to many recipients with a small amount of concurrency and a timeout
 * per send, so we don't hammer the SMTP server (blacklist risk) and a stuck
 * connection can't stall the whole batch.
 */
export async function sendMany(
  messages: MailMessage[],
  transport: Transporter | null,
  cfg: AppConfig,
  log: MailLogger,
  concurrency = 3,
  timeoutMs = 30_000,
): Promise<MailOutcome[]> {
  const results: MailOutcome[] = new Array(messages.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < messages.length) {
      const idx = cursor++;
      const m = messages[idx];
      // Per-send timeout so one stuck connection can't block the batch.
      const outcome = await withTimeout(
        sendOne(m, transport, cfg, log),
        timeoutMs,
        m.toEmail,
      );
      results[idx] = outcome;
    }
  }

  const workers: Promise<void>[] = [];
  const c = Math.max(1, Math.min(concurrency, messages.length));
  for (let i = 0; i < c; i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

async function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  email: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
        if (timer.unref) timer.unref();
      }),
    ]);
  } catch (err) {
    if (err instanceof Error && err.message === 'timeout') {
      // The underlying send is still in flight but we give up waiting; report
      // a generic failure (we do NOT log the draw content).
      return { toEmail: email, ok: false, reason: 'timeout' } as unknown as T;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function shorten(s: string): string {
  const clean = sanitizeHeader(s);
  return clean.length > 200 ? clean.slice(0, 200) + '…' : clean;
}

/**
 * Build the nodemailer transport from config, or null if not configured / in
 * dry-run. A failed transport build is a hard config error, so we throw.
 */
export function buildTransport(cfg: AppConfig): Transporter | null {
  if (cfg.MAIL_DRY_RUN) return null;
  const transport = nodemailer.createTransport({
    host: cfg.SMTP_HOST,
    port: cfg.SMTP_PORT,
    secure: cfg.SMTP_SECURE,
    auth: { user: cfg.SMTP_USER, pass: cfg.SMTP_PASS },
    // Bound connection/send time so a bad SMTP can't wedge the app.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    tls: { rejectUnauthorized: true },
  });
  return transport;
}
