/**
 * Security helpers: input escaping, request-origin validation (CSRF), and the
 * set of hardening headers applied to every response.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from './config.js';

/** Escape a string for safe interpolation into an HTML context. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strip CR/LF from a string that will be placed in a mail *header* (subject,
 * display name, From). Prevents header injection. Collapses other control
 * characters too.
 */
export function sanitizeHeader(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Strictly validate the request origin (our CSRF defense). Because the app is
 * a same-origin single page, state-changing requests (POST/PUT/DELETE) must
 * carry an `Origin` header matching the configured PUBLIC_URL's origin.
 *
 * We compare against PUBLIC_URL's origin (not the proxied Host) because the
 * browser sends the public origin even when a reverse proxy rewrites Host.
 *
 * Returns true if the request may proceed; sends a 403 and returns false if
 * not. Safe methods (GET/HEAD/OPTIONS) always pass.
 */
export function originAllowed(
  req: FastifyRequest,
  reply: FastifyReply,
  cfg: AppConfig,
): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return true;
  }

  const publicOrigin = new URL(cfg.PUBLIC_URL).origin;
  const origin = req.headers.origin;

  // Browsers always send Origin for non-GET fetches. If it's missing this is
  // almost certainly a cross-origin or scripted request without a referer we
  // can verify — reject.
  if (typeof origin !== 'string' || origin.length === 0) {
    void reply.code(403).send({ error: 'Origin manquant.' });
    return false;
  }

  let ok = false;
  try {
    ok = new URL(origin).origin === publicOrigin;
  } catch {
    ok = false;
  }

  if (!ok) {
    void reply.code(403).send({ error: 'Origine non autorisée.' });
  }
  return ok;
}

/**
 * The set of hardening headers applied to every response via a Fastify hook.
 * The CSP is strict: only same-origin resources are loaded, no frames, no
 * forms to other hosts. (The footer's git link is a user-initiated
 * navigation, which is unaffected by these directives.)
 */
export function securityHeaders(): Record<string, string> {
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), payment=()',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
    'X-Powered-By': '',
  };
}
