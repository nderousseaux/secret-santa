// Browser-side CSV importer (also run by the test suite in Node).
//
// Columns: name, email, exclusion, exclusion, ...
//   - a variable number of exclusions per row, each an *email* of someone the
//     row's person must not give to.
//
// Tolerated: a header row, a leading BOM, CRLF/CR/LF, `;` as well as `,`,
// surrounding whitespace, empty lines, and email case.
//
// The server re-validates everything on the draw request; this module only
// pre-fills the form, so its errors are a friendly early signal, not the
// source of truth.

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function isEmail(v) {
  return EMAIL_RE.test(v);
}

export function normEmail(v) {
  return String(v).trim().toLowerCase();
}

function isHeader(line) {
  const cells = line.split(/[;,]/).map((c) => c.trim().toLowerCase());
  return cells.includes('name') || cells[0] === 'name' || cells.includes('email');
}

/**
 * Parse a CSV string.
 * @returns {{participants: {name:string,email:string}[], exclusions: Object}}
 *   or {{errors: string[]}} on failure.
 */
export function parseCsv(input) {
  const text = String(input).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');

  const rows = [];
  const errors = [];
  const seen = new Map(); // normalized email -> first line number
  let firstContent = true;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i].trim();
    if (raw === '') continue;

    if (firstContent) {
      firstContent = false;
      if (isHeader(raw)) continue;
    }

    const cells = raw.split(/[;,]/).map((c) => c.trim());
    const name = cells[0] ?? '';
    const rawEmail = cells[1] ?? '';

    if (!rawEmail) {
      errors.push(`Ligne ${lineNo} : e-mail manquant.`);
      continue;
    }
    if (!isEmail(rawEmail)) {
      errors.push(`Ligne ${lineNo} : e-mail invalide « ${rawEmail} ».`);
      continue;
    }
    const email = normEmail(rawEmail);
    if (seen.has(email)) {
      errors.push(`Ligne ${lineNo} : e-mail en double « ${email} » (1re ligne ${seen.get(email)}).`);
      continue;
    }
    seen.set(email, lineNo);

    const exclusionRaw = cells.slice(2).filter((c) => c !== '');
    rows.push({ line: lineNo, name, email, exclusionRaw });
  }

  if (rows.length === 0) {
    return { errors: ['Aucun participant trouvé dans le fichier.'] };
  }

  // Second pass: an exclusion may reference a participant defined later.
  const known = new Set(seen.keys());
  for (const row of rows) {
    for (const rcptRaw of row.exclusionRaw) {
      if (normEmail(rcptRaw) === row.email) continue; // self is implicit, ignore
      if (!isEmail(rcptRaw)) {
        errors.push(`Ligne ${row.line} : exclusion « ${rcptRaw} » n'est pas un e-mail valide.`);
        continue;
      }
      if (!known.has(normEmail(rcptRaw))) {
        errors.push(`Ligne ${row.line} : exclusion « ${rcptRaw} » inconnue.`);
      }
    }
  }

  if (errors.length > 0) return { errors };

  const participants = rows.map((r) => ({ name: r.name.trim() || r.email, email: r.email }));
  const exclusions = {};
  for (const row of rows) {
    // Normalized, with self-exclusions dropped.
    const list = row.exclusionRaw.map(normEmail).filter((e) => e !== row.email);
    if (list.length > 0) exclusions[row.email] = list;
  }

  return { participants, exclusions };
}
