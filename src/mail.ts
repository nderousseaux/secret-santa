import nodemailer, { type SendMailOptions, type Transporter } from 'nodemailer';
import type { AppConfig } from './config.js';
import { formatFrom } from './config.js';
import { sanitizeHeader } from './security.js';
import type { MailTemplateSet, MailContext } from './templates.js';

/**
 * Mail delivery.
 *
 * One mail per participant, via nodemailer. The content is NOT hard-coded: it
 * is rendered from an operator-provided template set (see {@link MailTemplateSet}),
 * which exposes only the recipient's own draw — never the full participant list
 * or other attributions. A mail is sent as `multipart/alternative` (plain text
 * + HTML) when an HTML template is present; otherwise only the text is sent.
 *
 * Header safety: every user-supplied string that lands in a *header* (subject,
 * From, To, Reply-To) is stripped of CR/LF before use, which blocks header
 * injection. The subject is additionally cleaned (CR/LF + length) inside the
 * template set.
 *
 * `MAIL_DRY_RUN=true` never connects to SMTP: it renders the templates once per
 * recipient to *validate* the render, then logs a short recipient-only line
 * (no draw content, no rendered content) and returns ok.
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

/** Map a per-recipient draw onto the five variables the templates expose. */
function toContext(m: MailMessage, cfg: AppConfig): MailContext {
  return {
    event_name: m.eventName,
    budget: m.budget,
    giver_name: m.toName,
    receiver_name: m.recipientName,
    repo_url: cfg.REPO_URL,
  };
}

/**
 * Build a nodemailer payload for one recipient from the template set.
 * Exported for tests so the template wiring and headers can be asserted
 * directly. The subject/text/html are produced by the templates; only the
 * envelope (from/to/reply-to) is built here, with header-safe cleaning.
 */
export function buildMailOptions(
  m: MailMessage,
  cfg: AppConfig,
  templates: MailTemplateSet,
): SendMailOptions {
  const rendered = templates.render(toContext(m, cfg));
  const from = formatFrom(cfg.MAIL_FROM_NAME, cfg.MAIL_FROM_ADDRESS);
  const opts: SendMailOptions = {
    from,
    to: `${sanitizeHeader(m.toName)} <${sanitizeHeader(m.toEmail)}>`,
    subject: rendered.subject,
    text: rendered.text,
  };
  // multipart/alternative only when an HTML template exists.
  if (rendered.html) opts.html = rendered.html;
  if (cfg.MAIL_REPLY_TO) opts.replyTo = sanitizeHeader(cfg.MAIL_REPLY_TO);
  return opts;
}

/**
 * Send one mail. Returns an outcome; never throws (render + SMTP errors are
 * captured). In dry-run it renders the templates (to validate the render) and
 * logs a short recipient-only line.
 */
export async function sendOne(
  m: MailMessage,
  transport: Transporter | null,
  cfg: AppConfig,
  templates: MailTemplateSet,
  log: MailLogger,
): Promise<MailOutcome> {
  if (cfg.MAIL_DRY_RUN || transport === null) {
    // Dry run: validate that this recipient's mail renders, but log only the
    // recipient's address — never the draw or the rendered content.
    try {
      templates.render(toContext(m, cfg));
    } catch {
      log(`mail simulé (rendu en échec) vers ${m.toEmail}`);
      return { toEmail: m.toEmail, ok: false, reason: 'rendu du template en échec' };
    }
    log(`mail simulé pour ${m.toEmail}`);
    return { toEmail: m.toEmail, ok: true };
  }

  try {
    const opts = buildMailOptions(m, cfg, templates);
    const info = await transport.sendMail(opts);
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
  templates: MailTemplateSet,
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
        sendOne(m, transport, cfg, templates, log),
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
 * Build the nodemailer transport from config, or null if in dry-run. A failed
 * transport build is a hard config error, so we throw.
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
