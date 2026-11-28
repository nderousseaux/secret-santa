import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../public/csv.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function hasErrors(result: { errors?: string[]; participants?: unknown[] }): result is { errors: string[] } {
  return 'errors' in result && result.errors !== undefined;
}

describe('CSV parser', () => {
  it('parses the example CSV and forces kid → jerry', () => {
    const raw = readFileSync(path.resolve(HERE, '..', 'examples', 'exemple.csv'), 'utf8');
    const result = parseCsv(raw);
    expect(hasErrors(result)).toBe(false);

    const { participants, exclusions } = result as {
      participants: { name: string; email: string }[];
      exclusions: Record<string, string[]>;
    };
    expect(participants).toHaveLength(5);
    expect(participants.map((p) => p.email)).toEqual([
      'bob@home.net',
      'jerry@aol.com',
      'mom@hotmail.org',
      'dad@dad.org',
      'kid@kid.com',
    ]);
    // kid excludes mom, dad, bob.
    expect(exclusions['kid@kid.com'].sort()).toEqual([
      'bob@home.net',
      'dad@dad.org',
      'mom@hotmail.org',
    ]);
    // Nobody else has exclusions.
    expect(exclusions['bob@home.net']).toBeUndefined();
    expect(exclusions['jerry@aol.com']).toBeUndefined();
  });

  it('accepts a header-less file', () => {
    const csv = 'ada,ada@x.com,\nbo,bo@x.com,';
    const r = parseCsv(csv) as { participants: { email: string }[] };
    expect(r.participants).toHaveLength(2);
    expect(r.participants[0].email).toBe('ada@x.com');
  });

  it('accepts a header row (tolerated)', () => {
    const csv = 'name,email,exclusion\nada,ada@x.com,\nbo,bo@x.com,';
    const r = parseCsv(csv) as { participants: { email: string }[] };
    expect(r.participants.map((p) => p.email)).toEqual(['ada@x.com', 'bo@x.com']);
  });

  it('accepts a semicolon separator', () => {
    const csv = 'name;email;exclusion\nada;ada@x.com;\nbo;bo@x.com;';
    const r = parseCsv(csv) as { participants: { email: string }[] };
    expect(r.participants).toHaveLength(2);
  });

  it('accepts CRLF line endings and a BOM', () => {
    const csv = '\uFEFFada,ada@x.com\r\nbo,bo@x.com\r\n';
    const r = parseCsv(csv) as { participants: { email: string }[] };
    expect(r.participants.map((p) => p.email)).toEqual(['ada@x.com', 'bo@x.com']);
  });

  it('accepts blank lines and surrounding whitespace', () => {
    const csv = '\n  ada , ada@x.com ,\n\nbo , bo@x.com \n';
    const r = parseCsv(csv) as { participants: { name: string; email: string }[] };
    expect(r.participants[0]).toEqual({ name: 'ada', email: 'ada@x.com' });
    expect(r.participants[1].email).toBe('bo@x.com');
  });

  it('normalizes email case and reports duplicate emails by line', () => {
    // Same address, different case → duplicate.
    const csv = 'ada,ADA@x.com\nbo,ada@x.com\n';
    const r = parseCsv(csv);
    expect(hasErrors(r)).toBe(true);
    expect((r as { errors: string[] }).errors.join(' ')).toMatch(/en double/i);
    expect((r as { errors: string[] }).errors.join(' ')).toMatch(/Ligne 2/);
  });

  it('rejects an invalid email with the line number', () => {
    const csv = 'ada,not-an-email\nbo,bo@x.com\n';
    const r = parseCsv(csv);
    expect(hasErrors(r)).toBe(true);
    expect((r as { errors: string[] }).errors[0]).toMatch(/Ligne 1/);
    expect((r as { errors: string[] }).errors[0]).toMatch(/not-an-email/);
  });

  it('rejects an exclusion that references an unknown email', () => {
    const csv = 'ada,ada@x.com,ghost@nowhere.net\nbo,bo@x.com,\n';
    const r = parseCsv(csv);
    expect(hasErrors(r)).toBe(true);
    expect((r as { errors: string[] }).errors.join(' ')).toMatch(/inconnue|unknown/i);
  });

  it('rejects a file with no participants', () => {
    const r = parseCsv('');
    expect(hasErrors(r)).toBe(true);
    expect((r as { errors: string[] }).errors[0]).toMatch(/Aucun participant/i);
  });

  it('ignores self-exclusions (a person excluding their own email)', () => {
    const csv = 'ada,ada@x.com,ADA@x.com\nbo,bo@x.com\n';
    const r = parseCsv(csv) as { participants: { email: string }[]; exclusions: Record<string, string[]> };
    // Self-exclusion is dropped; no error.
    expect(r.exclusions['ada@x.com']).toBeUndefined();
  });
});
