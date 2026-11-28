import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  testEnv,
  exampleDrawRequest,
  ORIGINS,
  type ResultRow,
} from './helpers.js';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;

beforeAll(async () => {
  // High draw cap on the shared app so many tests don't couple to rate limits
  // (the dedicated rate-limit tests build their own apps with low caps).
  app = await buildApp(
    testEnv({ RATE_LIMIT_DRAW_PER_MIN: '1000', RATE_LIMIT_SEND_PER_HOUR: '1000' }),
    { logLevel: 'silent' },
  );
});
afterAll(async () => {
  await app.close();
});

/** Convenience: POST a JSON body with the valid Origin header. */
function post(path: string, body: unknown, extra: Record<string, string> = {}) {
  return app.inject({
    method: 'POST',
    url: path,
    headers: { ...ORIGINS, 'content-type': 'application/json', ...extra },
    payload: JSON.stringify(body),
  });
}
function get(path: string, extra: Record<string, string> = {}) {
  return app.inject({ method: 'GET', url: path, headers: extra });
}

describe('public surface', () => {
  it('serves the templated index with the repo URL', async () => {
    const r = await get('/');
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
    expect(r.body).toContain('Secret Santa');
    expect(r.body).toContain('http://repo.test'); // REPO_URL injected
    expect(r.body).not.toContain('{{REPO_URL}}'); // placeholder was replaced
  });

  it('applies hardening headers to responses', async () => {
    const r = await get('/');
    expect(r.headers['content-security-policy']).toMatch(/default-src 'self'/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['permissions-policy']).toBeDefined();
  });

  it('serves the health check', async () => {
    const r = await get('/health');
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true });
  });

  it('serves the example CSV as a download', async () => {
    const r = await get('/examples/exemple.csv');
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.headers['content-disposition']).toContain('attachment');
    expect(r.body).toContain('kid@kid.com');
  });

  it('serves static assets (css)', async () => {
    const r = await get('/static/styles.css');
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/css');
  });
});

describe('draw → results → send flow (dry-run)', () => {
  it('returns config that reflects the instance', async () => {
    const r = await get('/api/config');
    const cfg = JSON.parse(r.body);
    expect(cfg.locked).toBe(false);
    expect(cfg.dryRun).toBe(true);
    expect(cfg.repoUrl).toBe('http://repo.test');
  });

  it('draws the example (kid → jerry), reveals results, sends to all', async () => {
    // Draw.
    const d = await post('/api/draw', exampleDrawRequest());
    expect(d.statusCode, d.body).toBe(200);
    const { drawId } = JSON.parse(d.body);
    expect(typeof drawId).toBe('string');
    expect(drawId.length).toBeGreaterThanOrEqual(16);

    // Results: kid (kid@kid.com) gives to jerry.
    const res = await get(`/api/results?drawId=${drawId}`);
    expect(res.statusCode).toBe(200);
    const rows: ResultRow[] = JSON.parse(res.body).rows;
    expect(rows).toHaveLength(5);
    const kid = rows.find((x) => x.giverEmail === 'kid@kid.com');
    expect(kid, 'kid should be in the results').toBeDefined();
    expect(kid?.receiverEmail).toBe('jerry@aol.com');
    // No self-gifting anywhere.
    for (const r of rows) expect(r.giverEmail).not.toBe(r.receiverEmail);

    // Send (dry-run) → all ok, draw consumed.
    const s = await post('/api/send', { drawId });
    expect(s.statusCode).toBe(200);
    const sent = JSON.parse(s.body);
    expect(sent.allSent).toBe(true);
    expect(sent.report).toHaveLength(5);
    expect(sent.report.every((x: { ok: boolean }) => x.ok)).toBe(true);

    // After a full send the draw is gone: results + send fail with 410.
    const res2 = await get(`/api/results?drawId=${drawId}`);
    expect(res2.statusCode).toBe(410);
  });

  it('does NOT reveal an arbitrary relay: send requires a stored draw', async () => {
    // Unknown drawId → 410.
    const r = await post('/api/send', { drawId: 'does-not-exist-0000000000' });
    expect(r.statusCode).toBe(410);
  });

  it('cannot retry an email that is not part of the draw', async () => {
    const d = await post('/api/draw', exampleDrawRequest());
    const { drawId } = JSON.parse(d.body);
    const r = await post('/api/send', {
      drawId,
      retryEmails: ['attacker@evil.com'],
    });
    expect(r.statusCode).toBe(400);
  });

  it('supports retry of only the failed subset', async () => {
    const d = await post('/api/draw', exampleDrawRequest());
    const { drawId } = JSON.parse(d.body);
    // In dry-run everything succeeds, so sending a subset still works and the
    // draw is NOT consumed (only 1 of 5 sent).
    const r = await post('/api/send', {
      drawId,
      retryEmails: ['kid@kid.com'],
    });
    expect(r.statusCode).toBe(200);
    const sent = JSON.parse(r.body);
    expect(sent.report).toHaveLength(1);
    expect(sent.allSent).toBe(false); // only one sent
    // The draw still exists (not all sent).
    const res = await get(`/api/results?drawId=${drawId}`);
    expect(res.statusCode).toBe(200);
  });
});

describe('validation', () => {
  it('rejects fewer than 3 participants', async () => {
    const body = exampleDrawRequest();
    body.participants = body.participants.slice(0, 2);
    body.exclusions = {};
    const r = await post('/api/draw', body);
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body).error).toMatch(/3 participants/i);
  });

  it('rejects duplicate emails', async () => {
    const body = exampleDrawRequest();
    body.participants[1].email = body.participants[0].email;
    const r = await post('/api/draw', body);
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body).error).toMatch(/double/i);
  });

  it('rejects an invalid email', async () => {
    const body = exampleDrawRequest();
    body.participants[0].email = 'not-an-email';
    const r = await post('/api/draw', body);
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body).error).toMatch(/invalide/i);
  });

  it('rejects an exclusion referencing an unknown email', async () => {
    const body = exampleDrawRequest();
    body.exclusions['bob@home.net'] = ['ghost@nowhere.net'];
    const r = await post('/api/draw', body);
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body).error).toMatch(/inconnue/i);
  });

  it('returns a clear 409 when the draw is impossible', async () => {
    const body = exampleDrawRequest();
    // kid now excludes everyone → no valid recipient.
    body.exclusions['kid@kid.com'] = [
      'jerry@aol.com',
      'mom@hotmail.org',
      'dad@dad.org',
      'bob@home.net',
    ];
    const r = await post('/api/draw', body);
    expect(r.statusCode).toBe(409);
    expect(JSON.parse(r.body).error).toMatch(/impossible|destinataire/i);
  });

  it('rejects a malformed body', async () => {
    const r = await post('/api/draw', { event: 'nope', participants: 'nope' });
    expect(r.statusCode).toBe(400);
  });

  it('rejects a bot via the honeypot', async () => {
    const body = exampleDrawRequest();
    body.website = 'http://spam.example'; // hidden field filled by a bot
    const r = await post('/api/draw', body);
    expect(r.statusCode).toBe(400);
  });
});

describe('CSRF / origin', () => {
  it('rejects a state-changing request with a wrong Origin', async () => {
    const r = await post('/api/draw', exampleDrawRequest(), {
      origin: 'http://evil.example',
    });
    expect(r.statusCode).toBe(403);
  });

  it('rejects a state-changing request with no Origin', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/draw',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(exampleDrawRequest()),
    });
    expect(r.statusCode).toBe(403);
  });

  it('allows a GET without Origin', async () => {
    const r = await get('/api/config');
    expect(r.statusCode).toBe(200);
  });
});

describe('rate limiting', () => {
  it('429s the send endpoint once the per-hour cap is exceeded', async () => {
    // Fresh app with a 1/hour send cap and a high draw cap (draws are free here).
    const fresh = await buildApp(
      testEnv({ RATE_LIMIT_SEND_PER_HOUR: '1', RATE_LIMIT_DRAW_PER_MIN: '50' }),
      { logLevel: 'silent' },
    );
    const send = (drawId: string) =>
      fresh.inject({
        method: 'POST',
        url: '/api/send',
        headers: { ...ORIGINS, 'content-type': 'application/json' },
        payload: JSON.stringify({ drawId }),
      });
    const draw = () =>
      fresh.inject({
        method: 'POST',
        url: '/api/draw',
        headers: { ...ORIGINS, 'content-type': 'application/json' },
        payload: JSON.stringify(exampleDrawRequest()),
      });
    try {
      const drawId = JSON.parse((await draw()).body).drawId;
      expect((await send(drawId)).statusCode).toBe(200); // first send allowed

      const drawId2 = JSON.parse((await draw()).body).drawId;
      expect((await send(drawId2)).statusCode).toBe(429); // over the per-hour cap
    } finally {
      await fresh.close();
    }
  });

  it('429s the draw endpoint once the per-minute cap is exceeded', async () => {
    const fresh = await buildApp(
      testEnv({ RATE_LIMIT_DRAW_PER_MIN: '2', RATE_LIMIT_SEND_PER_HOUR: '50' }),
      { logLevel: 'silent' },
    );
    try {
      const draw = () =>
        fresh.inject({
          method: 'POST',
          url: '/api/draw',
          headers: { ...ORIGINS, 'content-type': 'application/json' },
          payload: JSON.stringify(exampleDrawRequest()),
        });
      expect((await draw()).statusCode).toBe(200);
      expect((await draw()).statusCode).toBe(200);
      expect((await draw()).statusCode).toBe(429);
    } finally {
      await fresh.close();
    }
  });
});

describe('access password', () => {
  let locked: FastifyInstance;
  beforeAll(async () => {
    locked = await buildApp(testEnv({ ACCESS_PASSWORD: 'hunter2secret' }), {
      logLevel: 'silent',
    });
  });
  afterAll(async () => {
    await locked.close();
  });

  it('reports the instance as locked', async () => {
    const r = await locked.inject({ method: 'GET', url: '/api/config' });
    expect(JSON.parse(r.body).locked).toBe(true);
  });

  it('rejects a protected draw without a session', async () => {
    const r = await locked.inject({
      method: 'POST',
      url: '/api/draw',
      headers: { ...ORIGINS, 'content-type': 'application/json' },
      payload: JSON.stringify(exampleDrawRequest()),
    });
    expect(r.statusCode).toBe(401);
  });

  it('logs in with the right password and draws with the session cookie', async () => {
    const login = await locked.inject({
      method: 'POST',
      url: '/api/auth',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ password: 'hunter2secret' }),
    });
    expect(login.statusCode).toBe(200);
    const rawCookie = login.headers['set-cookie'];
    const setCookie = Array.isArray(rawCookie) ? rawCookie[0] : rawCookie ?? '';
    expect(setCookie).toMatch(/ss-session=/);
    const cookie = setCookie.split(';')[0];

    const draw = await locked.inject({
      method: 'POST',
      url: '/api/draw',
      headers: { ...ORIGINS, 'content-type': 'application/json', cookie },
      payload: JSON.stringify(exampleDrawRequest()),
    });
    expect(draw.statusCode).toBe(200);
  });

  it('rejects a wrong password', async () => {
    const r = await locked.inject({
      method: 'POST',
      url: '/api/auth',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ password: 'wrong' }),
    });
    expect(r.statusCode).toBe(401);
  });
});
