import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  resolveTemplateDir,
  loadMailTemplates,
  TemplateStartupError,
} from '../src/templates.js';
import {
  buildMailOptions,
  sendOne,
  type MailMessage,
} from '../src/mail.js';
import { testEnv } from './helpers.js';

const cfg = testEnv({ MAIL_DRY_RUN: 'true', REPO_URL: 'http://repo.test' });

// The five variables a template may use.
const DUMMY = {
  event_name: 'Noël 2026',
  budget: '20 €',
  giver_name: 'Alice',
  receiver_name: 'Bob',
  repo_url: 'http://repo.test',
};

/** Write a template dir from a map of filename -> content (optional entries omitted). */
function writeTemplateDir(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ss-templates-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content, 'utf8');
  }
  return dir;
}

let made: string[] = [];
function track(dir: string): string {
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
  made = [];
});

// --- Default (bundled) template -------------------------------------------
describe('default bundled template', () => {
  it('renders subject, text and html with the five variables', () => {
    const dir = resolveTemplateDir(''); // bundled default
    expect(dir).toContain(path.join('templates', 'default'));
    const set = loadMailTemplates(dir);
    expect(set.hasHtml).toBe(true);

    const r = set.render(DUMMY);
    expect(r.subject).toContain('🎅 Secret Santa');
    expect(r.subject).toContain('Noël 2026');
    expect(r.subject).toMatch(/ton tirage/);
    expect(r.text).toContain('Alice');
    expect(r.text).toContain('Bob');
    expect(r.text).toContain('20 €');
    expect(r.html).toBeDefined();
    expect(r.html).toContain('Bob'); // the draw is present in the HTML too
  });

  it('exposes only the five variables to the template', () => {
    const dir = writeTemplateDir({
      'subject.txt.j2': 's',
      'body.txt.j2': '{{ event_name }}|{{ budget }}|{{ giver_name }}|{{ receiver_name }}|{{ repo_url }}',
    });
    track(dir);
    const set = loadMailTemplates(dir);
    const r = set.render(DUMMY);
    expect(r.text).toBe(`Noël 2026|20 €|Alice|Bob|http://repo.test`);
  });
});

// --- Custom (operator) template -------------------------------------------
describe('custom operator template', () => {
  it('renders a valid custom template from MAIL_TEMPLATE_DIR', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 'Cadeau pour {{ giver_name }}',
        'body.txt.j2': 'Cher {{ giver_name }}, offre à {{ receiver_name }}. Budget: {{ budget }}.',
      }),
    );
    const set = loadMailTemplates(dir);
    expect(set.hasHtml).toBe(false); // no body.html.j2 → text only
    const r = set.render(DUMMY);
    expect(r.subject).toBe('Cadeau pour Alice');
    expect(r.text).toContain('offre à Bob');
    expect(r.text).toContain('Budget: 20 €');
    expect(r.html).toBeUndefined();
  });

  it('supports Jinja filters in a custom template', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2': '{{ giver_name|upper }}',
      }),
    );
    const set = loadMailTemplates(dir);
    expect(set.render(DUMMY).text).toBe('ALICE');
  });
});

// --- Startup validation (refuses to start) --------------------------------
describe('startup validation (app refuses to start)', () => {
  it('fails when the directory does not exist', () => {
    expect(() => loadMailTemplates(path.join(tmpdir(), 'no-such-dir-xyz'))).toThrow(
      TemplateStartupError,
    );
  });

  it('fails when subject.txt.j2 is missing', () => {
    const dir = track(writeTemplateDir({ 'body.txt.j2': 'hello' }));
    expect(() => loadMailTemplates(dir)).toThrow(/subject\.txt\.j2/);
  });

  it('fails when body.txt.j2 is missing', () => {
    const dir = track(writeTemplateDir({ 'subject.txt.j2': 'hello' }));
    expect(() => loadMailTemplates(dir)).toThrow(/body\.txt\.j2/);
  });

  it('fails on invalid Jinja syntax, naming the file and line', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2': 'line one\n{% if %} broken here',
      }),
    );
    expect(() => loadMailTemplates(dir)).toThrow(/body\.txt\.j2/);
  });

  it('fails on an unknown variable (strict mode), not an empty string', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2': 'Bonjour {{ giver_name }}, offre à {{ nonexistent_var }}.',
      }),
    );
    expect(() => loadMailTemplates(dir)).toThrow(/body\.txt\.j2/);
  });

  it('fails when a template uses a forbidden include', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2': '{% include "secret.j2" %} hello',
      }),
    );
    expect(() => loadMailTemplates(dir)).toThrow(/[iI]nclude/);
  });

  it('fails when a template uses a forbidden extends', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2': '{% extends "base.j2" %}',
      }),
    );
    expect(() => loadMailTemplates(dir)).toThrow(/[Ee]xtends/);
  });
});

// --- Subject safety (header-injection defense) ----------------------------
describe('subject cleaning (header-injection defense)', () => {
  it('strips CR/LF injected through event_name', () => {
    const dir = track(
      writeTemplateDir({
        // Trailing newline in the template + one injected via the variable.
        'subject.txt.j2': 'Sujet « {{ event_name }} »\n',
        'body.txt.j2': 'x',
      }),
    );
    const set = loadMailTemplates(dir);
    const malicious = {
      ...DUMMY,
      event_name: 'Noël\r\nBcc: attacker@evil.com',
    };
    const subject = set.render(malicious).subject;
    // No line breaks survive → no header injection is possible.
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject).toContain('Noël');
    // The injected header is neutralized (kept inline, no CRLF to split on).
    expect(subject).toBe('Sujet « Noël Bcc: attacker@evil.com »');
  });

  it('caps the subject length', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': '{{ event_name }}',
        'body.txt.j2': 'x',
      }),
    );
    const set = loadMailTemplates(dir);
    const longName = 'x'.repeat(1000);
    const subject = set.render({ ...DUMMY, event_name: longName }).subject;
    expect(subject.length).toBeLessThanOrEqual(250);
  });
});

// --- HTML escaping (XSS defense) -----------------------------------------
describe('HTML body escaping', () => {
  it('escapes a name containing <script> in the HTML body', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2': 'x',
        'body.html.j2': '<p>{{ receiver_name }}</p>',
      }),
    );
    const set = loadMailTemplates(dir);
    const ctx = { ...DUMMY, receiver_name: '<script>alert(1)</script>' };
    const r = set.render(ctx);
    // Raw markup must NOT be emitted; it is escaped by the HTML autoescape.
    expect(r.html).not.toContain('<script>alert(1)</script>');
    expect(r.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('does NOT double-escape in the plain-text body (autoescape off)', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2': 'Budget: {{ budget }}',
      }),
    );
    const set = loadMailTemplates(dir);
    // A plain `&` in the budget must stay a literal `&`, not `&amp;`.
    expect(set.render({ ...DUMMY, budget: '10 & 20' }).text).toBe('Budget: 10 & 20');
  });
});

// --- Mail options + dry-run ----------------------------------------------
describe('buildMailOptions + dry-run sendOne', () => {
  const msg: MailMessage = {
    toEmail: 'alice@example.com',
    toName: 'Alice',
    recipientName: 'Bob',
    eventName: 'Noël 2026',
    budget: '20 €',
  };

  it('builds multipart/alternative options (subject + text + html)', () => {
    const set = loadMailTemplates(resolveTemplateDir(''));
    const opts = buildMailOptions(msg, cfg, set);
    expect(opts.subject).toContain('Noël 2026');
    expect(opts.subject).not.toMatch(/[\r\n]/);
    expect(opts.text).toContain('Bob');
    expect(opts.html).toContain('Bob');
    expect(opts.to).toBe('Alice <alice@example.com>');
    expect(opts.from).toMatch(/<santa@test\.dev>/);
    expect(opts.replyTo).toBe('santa@test.dev');
  });

  it('sends text-only (no html) when the template has no HTML part', () => {
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2': 'offre à {{ receiver_name }}',
      }),
    );
    const set = loadMailTemplates(dir);
    const opts = buildMailOptions(msg, cfg, set);
    expect(opts.html).toBeUndefined();
    expect(opts.text).toContain('Bob');
  });

  it('strips CR/LF from the To header display name', () => {
    const set = loadMailTemplates(resolveTemplateDir(''));
    const evil: MailMessage = { ...msg, toName: 'Alice\nBcc: evil@x.com' };
    const opts = buildMailOptions(evil, cfg, set);
    expect(opts.to).not.toMatch(/[\r\n]/);
  });

  it('dry-run validates the render and does NOT log the content', async () => {
    const set = loadMailTemplates(resolveTemplateDir(''));
    const lines: string[] = [];
    const log = (m: string) => lines.push(m);
    const outcome = await sendOne(msg, null, cfg, set, log);
    expect(outcome.ok).toBe(true);
    // A short recipient-only line is logged — never the draw or the body.
    expect(lines.join('\n')).toMatch(/mail simulé pour alice@example\.com/);
    expect(lines.join('\n')).not.toContain('Bob'); // draw content not logged
    expect(lines.join('\n')).not.toContain('Noël 2026');
    expect(lines.join('\n')).not.toContain('20 €');
  });

  it('dry-run reports a render failure without leaking content', async () => {
    // A healthy template that passes startup can still fail to render for a
    // specific recipient's data (e.g. a value hitting a bad filter branch).
    // Simulate it directly: the dry-run path must log a short line and report
    // failure, WITHOUT ever logging the draw or the rendered content.
    const okSet = loadMailTemplates(resolveTemplateDir(''));
    const throwingSet = {
      dir: okSet.dir,
      hasHtml: okSet.hasHtml,
      render(): never {
        throw new Error('boom: render failed');
      },
    };
    const lines: string[] = [];
    const outcome = await sendOne(msg, null, cfg, throwingSet, (m) => lines.push(m));
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toMatch(/rendu/);
    // Only a recipient-identified line — no draw content, no rendered content.
    const joined = lines.join('\n');
    expect(joined).toContain('alice@example.com');
    expect(joined).not.toContain('Bob');
    expect(joined).not.toContain('Noël 2026');
  });

  it('never includes other participants: only the recipient draw is exposed', () => {
    // The template only has access to the five vars; there is no participants
    // list or full assignment available to render.
    const dir = track(
      writeTemplateDir({
        'subject.txt.j2': 's',
        'body.txt.j2':
          'to={{ giver_name }}|to2={{ receiver_name }}|ev={{ event_name }}|b={{ budget }}|r={{ repo_url }}',
      }),
    );
    const set = loadMailTemplates(dir);
    const text = set.render(DUMMY).text;
    // Exactly the five variables, nothing else — no way to reach a full list.
    expect(text).toBe('to=Alice|to2=Bob|ev=Noël 2026|b=20 €|r=http://repo.test');
  });
});
