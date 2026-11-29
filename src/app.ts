import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyCookie from '@fastify/cookie';
import type { Transporter } from 'nodemailer';
import { z } from 'zod';
import type { AppConfig } from './config.js';
import { TtlStore } from './store.js';
import { RateLimiter } from './ratelimit.js';
import {
  buildTransport,
  sendMany,
  type MailMessage,
} from './mail.js';
import { resolveTemplateDir, loadMailTemplates } from './templates.js';
import { NoSolutionError, defaultRng, draw, isValid } from './draw.js';
import { buildIndexExclusions, normEmail } from './model.js';
import {
  HONEYPOT_FIELD,
  DrawRequestSchema,
  buildDrawInput,
  toStoredDraw,
  type StoredDraw,
  type DrawRequest,
} from './validate.js';
import { originAllowed, securityHeaders } from './security.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, '..', 'public');
const SESSION_COOKIE = 'ss-session';
const BODY_LIMIT = 200 * 1024; // 200 KB — plenty for 500 participants + exclusions
const AUTH_MAX_PER_MIN = 10;

/** Minimal, validated body for the send endpoint. */
const SendRequestSchema = z.object({
  drawId: z.string().min(16).max(128),
  // Optional subset of participant emails to (re)send; must be a subset of the
  // draw's participants (validated in the handler).
  retryEmails: z.array(z.string().min(3).max(254)).max(500).default([]),
});

/**
 * Build the Fastify application from a validated config. Returns a registered
 * app ready to `listen` (the caller invokes `listen`).
 */
export async function buildApp(
  cfg: AppConfig,
  opts: { logLevel?: string } = {},
): Promise<FastifyInstance> {
  // Load + validate the mail templates FIRST: a missing file, invalid syntax,
  // unknown variable, or forbidden include/extends makes the app refuse to
  // start (TemplateStartupError names the file and line). The path is resolved
  // once; nothing else is read from the template directory.
  const templates = loadMailTemplates(resolveTemplateDir(cfg.MAIL_TEMPLATE_DIR));

  // In-memory stores (no durable storage anywhere).
  const drawStore = new TtlStore<StoredDraw>(cfg.DRAW_TTL_MINUTES * 60_000);
  const sessionStore = new TtlStore<boolean>(cfg.DRAW_TTL_MINUTES * 60_000);

  // Per-IP rate limiters.
  const drawLimiter = new RateLimiter(cfg.RATE_LIMIT_DRAW_PER_MIN, 60_000);
  const sendLimiter = new RateLimiter(cfg.RATE_LIMIT_SEND_PER_HOUR, 3_600_000);
  const authLimiter = new RateLimiter(AUTH_MAX_PER_MIN, 60_000);

  // Mail transport (null in dry-run — nothing is sent).
  const transport: Transporter | null = cfg.MAIL_DRY_RUN ? null : buildTransport(cfg);

  // Periodic cleanup so memory stays bounded even with little traffic.
  const purge = setInterval(() => {
    drawStore.purge();
    sessionStore.purge();
    drawLimiter.prune();
    sendLimiter.prune();
    authLimiter.prune();
  }, 5 * 60_000);
  purge.unref?.();

  const app = Fastify({
    logger: {
      level: opts.logLevel ?? 'info',
      // Request logs omit query strings (so drawId tokens don't leak to logs).
      serializers: {
        req: (req: FastifyRequest) => ({
          method: req.method,
          url: req.url.split('?')[0],
          ip: req.ip,
        }),
      },
    },
    // Behind a reverse proxy, use X-Forwarded-For to recover the real client IP.
    trustProxy: cfg.TRUST_PROXY,
    bodyLimit: BODY_LIMIT,
  });

  // Cookie support (session cookie is HttpOnly + SameSite; not signed — the
  // value is an unguessable random id whose meaning lives server-side).
  await app.register(fastifyCookie);

  // --- Hardening headers on every response ---
  const headers = securityHeaders();
  app.addHook('onSend', async (_req, reply) => {
    for (const [k, v] of Object.entries(headers)) reply.header(k, v);
  });

  // --- Helpers ---
  const https = new URL(cfg.PUBLIC_URL).protocol === 'https:';

  function requireAuth(req: FastifyRequest, reply: FastifyReply): boolean {
    if (!cfg.ACCESS_PASSWORD) return true; // open instance
    const id = req.cookies[SESSION_COOKIE];
    if (!id || !sessionStore.has(id)) {
      reply.code(401).send({ error: 'Non authentifié.' });
      return false;
    }
    return true;
  }

  function setSessionCookie(reply: FastifyReply, id: string): void {
    reply.setCookie(SESSION_COOKIE, id, {
      httpOnly: true,
      sameSite: 'strict',
      secure: https,
      path: '/',
      maxAge: 60 * 60,
    });
  }

  function checkPassword(candidate: string): boolean {
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(cfg.ACCESS_PASSWORD, 'utf8');
    if (a.length !== b.length) {
      // Compare against an equal-length dummy to keep timing roughly uniform.
      timingSafeEqual(a, Buffer.alloc(a.length));
      return false;
    }
    return timingSafeEqual(a, b);
  }

  // --- Static assets (CSS / JS) ---
  await app.register(fastifyStatic, {
    root: PUBLIC_DIR,
    prefix: '/static/',
    decorateReply: false,
    index: false,
    maxAge: 0, // assets are small; propagate changes fast
  });

  // --- Health check (Docker HEALTHCHECK + compose) ---
  app.get('/health', async (_req, reply) => {
    return reply.send({ ok: true });
  });

  // --- Index (templated single page) ---
  const template = readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  app.get('/', async (_req, reply) => {
    const html = template.replaceAll('{{REPO_URL}}', cfg.REPO_URL);
    reply.header('content-type', 'text/html; charset=utf-8');
    return reply.send(html);
  });

  // --- Example CSV (downloadable; single source of truth, also used by tests) ---
  const EXAMPLE_CSV = path.resolve(HERE, '..', 'examples', 'exemple.csv');
  app.get('/examples/exemple.csv', async (_req, reply) => {
    if (!existsSync(EXAMPLE_CSV)) {
      return reply.code(404).send({ error: 'Exemple introuvable.' });
    }
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="exemple.csv"');
    return reply.send(readFileSync(EXAMPLE_CSV));
  });

  // --- Public config (no secrets) ---
  app.get('/api/config', async (_req, reply) => {
    return reply.send({
      locked: !!cfg.ACCESS_PASSWORD,
      repoUrl: cfg.REPO_URL,
      maxParticipants: cfg.MAX_PARTICIPANTS,
      dryRun: cfg.MAIL_DRY_RUN,
    });
  });

  // --- Auth (login) ---
  app.post('/api/auth', async (req, reply) => {
    if (!cfg.ACCESS_PASSWORD) {
      return reply.code(400).send({ error: "L'accès est ouvert." });
    }
    if (!authLimiter.allow(req.ip)) {
      return reply.code(429).send({ error: 'Trop de tentatives.' });
    }
    const body = (req.body ?? {}) as { password?: unknown };
    if (typeof body.password !== 'string') {
      return reply.code(400).send({ error: 'Mot de passe manquant.' });
    }
    if (!checkPassword(body.password)) {
      app.log.warn('echec authentication');
      return reply.code(401).send({ error: 'Mot de passe incorrect.' });
    }
    const id = sessionStore.put(true);
    setSessionCookie(reply, id);
    app.log.info('authentication ok');
    return reply.send({ ok: true });
  });

  // --- Auth (logout) ---
  app.post('/api/logout', async (req, reply) => {
    const id = req.cookies[SESSION_COOKIE];
    if (id) sessionStore.delete(id);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.send({ ok: true });
  });

  // --- Draw ---
  app.post('/api/draw', async (req, reply) => {
    if (!originAllowed(req, reply, cfg)) return;
    if (!requireAuth(req, reply)) return;

    if (!drawLimiter.allow(req.ip)) {
      return reply.code(429).send({ error: 'Trop de tirages, réessayez plus tard.' });
    }

    // Strictly validate the body (never trust the client).
    const parsed = DrawRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path?.length ? ` (${issue.path.join('.')})` : '';
      return reply.code(400).send({ error: `Données invalides${where}.` });
    }
    const data: DrawRequest = parsed.data;

    // Honeypot: hidden field filled by bots; a human never sees or fills it.
    if (data[HONEYPOT_FIELD].trim() !== '') {
      app.log.warn('honeypot triggered');
      return reply.code(400).send({ error: 'Demande rejetée.' });
    }

    // Build + validate the draw input (bounds, emails, exclusion integrity).
    const built = buildDrawInput(data, cfg.MAX_PARTICIPANTS);
    if ('error' in built) {
      return reply.code(400).send({ error: built.error });
    }

    const n = built.input.participants.length;
    const indexExclusions = buildIndexExclusions(
      built.input.participants,
      built.input.exclusions,
    );
    // Global shape constraints. Forcing a single (Hamiltonian) cycle already
    // forbids 2-cycles, so noTwoCycles is implied.
    const noTwoCycles = data.noTwoCycles || data.hamiltonian;
    const drawOpts = { noTwoCycles, hamiltonian: data.hamiltonian };

    let assignment: number[];
    try {
      const result = draw(n, indexExclusions, defaultRng(), drawOpts);
      // Defensive: the result must satisfy every invariant before we store it.
      if (!isValid(result.assignment, n, indexExclusions, drawOpts)) {
        throw new Error('draw invariant violated');
      }
      assignment = result.assignment;
    } catch (e) {
      if (e instanceof NoSolutionError) {
        const shape = data.hamiltonian
          ? ' ou le cycle complet demandé'
          : noTwoCycles
            ? ' ou l’interdiction des cycles courts'
            : '';
        return reply.code(409).send({
          error:
            'Aucun tirage n’est possible avec ces exclusions' + shape +
            ' : au moins une personne est bloquée. Assouplissez quelques exclusions.',
        });
      }
      if (e instanceof RangeError) {
        return reply.code(409).send({
          error: 'Une personne n’a aucun destinataire possible (exclusions trop strictes).',
        });
      }
      throw e;
    }

    const stored = toStoredDraw(built.input, { assignment });
    const id = drawStore.put(stored);
    app.log.info({ participants: n }, 'draw ok');
    // Response/log never include the assignment or names.
    return reply.send({ drawId: id, participantCount: n });
  });

  // --- Results (revealed by the organizer; the UI keeps them masked until clicked) ---
  app.get('/api/results', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const q = req.query as { drawId?: string };
    const stored = q.drawId ? drawStore.get(q.drawId) : undefined;
    if (!stored) {
      return reply.code(410).send({ error: 'Tirage expiré ou introuvable.' });
    }
    const rows = stored.assignment.map((receiver, giver) => ({
      giver: stored.participants[giver].name,
      giverEmail: stored.participants[giver].email,
      receiver: stored.participants[receiver].name,
      receiverEmail: stored.participants[receiver].email,
    }));
    return reply.send({ event: stored.event, rows });
  });

  // --- Send ---
  app.post('/api/send', async (req, reply) => {
    if (!originAllowed(req, reply, cfg)) return;
    if (!requireAuth(req, reply)) return;

    const body = SendRequestSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ error: 'Requête d’envoi invalide.' });
    }
    const { drawId, retryEmails } = body.data;

    const stored = drawStore.get(drawId);
    if (!stored) {
      return reply.code(410).send({ error: 'Tirage expiré ou déjà envoyé.' });
    }
    if (!sendLimiter.allow(req.ip)) {
      return reply.code(429).send({ error: 'Trop d’envois, réessayez plus tard.' });
    }

    // Build the (fixed) mail content from the stored draw. The client only ever
    // supplies drawId + an optional subset of emails to retry — never the
    // attribution itself — so the page cannot become an arbitrary mail relay.
    const allMessages: MailMessage[] = stored.participants.map((p, i) => ({
      toEmail: p.email,
      toName: p.name,
      recipientName: stored.participants[stored.assignment[i]].name,
      eventName: stored.event.name,
      budget: stored.event.budget,
    }));

    let toSend = allMessages;
    if (retryEmails.length > 0) {
      const known = new Set(stored.participants.map((p) => p.email));
      const subset = new Set(retryEmails.map(normEmail));
      for (const e of subset) {
        if (!known.has(e)) {
          return reply
            .code(400)
            .send({ error: `Adresse inconnue dans ce tirage : ${e}.` });
        }
      }
      toSend = allMessages.filter((m) => subset.has(m.toEmail));
      if (toSend.length === 0) {
        return reply.code(400).send({ error: 'Aucun destinataire à envoyer.' });
      }
    }

    // Bounded concurrency + per-send timeouts. The per-recipient log lines only
    // carry the recipient's own address and a short status — never the draw
    // content or mail body. In dry-run this is the expected "mail simulé pour…".
    const outcomes = await sendMany(toSend, transport, cfg, templates, (msg) => app.log.info(msg));
    for (const o of outcomes) if (o.ok) stored.sentOk.add(o.toEmail);
    const okCount = outcomes.filter((o) => o.ok).length;
    app.log.info({ ok: okCount, failed: toSend.length - okCount }, 'send done');

    const report = outcomes.map((o) => {
      const p = stored.participants.find((x) => x.email === o.toEmail);
      return {
        email: o.toEmail,
        name: p?.name ?? o.toEmail,
        ok: o.ok,
        reason: o.reason,
      };
    });

    // If every participant has been mailed, the draw is complete — drop it.
    const allSent = stored.participants.every((p) => stored.sentOk.has(p.email));
    if (allSent) drawStore.delete(drawId);

    return reply.send({
      report,
      allSent,
      drawId: allSent ? null : drawId,
    });
  });

  // --- Not found / errors ---
  app.setNotFoundHandler(async (_req, reply) => {
    return reply.code(404).send({ error: 'Introuvable.' });
  });
  app.setErrorHandler(async (err: FastifyError, _req, reply) => {
    app.log.error({ err: err.message }, 'internal error');
    return reply.code(500).send({ error: 'Une erreur est survenue.' });
  });

  return app;
}
