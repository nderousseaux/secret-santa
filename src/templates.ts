import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Environment as NjkEnvironment, Template as NjkTemplate } from 'nunjucks';

/**
 * Mail templates (Nunjucks, Jinja2-compatible syntax).
 *
 * The mail content is NOT hard-coded: it comes from a template *directory*
 * chosen by the operator (via `MAIL_TEMPLATE_DIR`), with a sober default bundled
 * into the image. A template directory holds up to three files:
 *
 *   subject.txt.j2   the subject line (required)
 *   body.txt.j2      the plain-text body (required)
 *   body.html.j2     the HTML body (optional — if absent, only text is sent)
 *
 * Security model:
 *  - Every template is loaded + compiled ONCE at startup. The app refuses to
 *    start if a required file is missing, the syntax is invalid, or a variable
 *    is unknown (strict mode: an unknown variable is an error, not an empty
 *    string). The error names the file and line.
 *  - Templates are rendered with a *fixed* set of five variables (see
 *    {@link MailContext}) — only the recipient's own draw, never the full
 *    participant list or other attributions.
 *  - Autoescape is ON for the HTML body (user-supplied names can't inject
 *    markup) and OFF for the subject/text (they're not HTML; we don't want
 *    `&` turned into `&amp;`).
 *  - `{% include %}` / `{% extends %}` / `{% import %}` / `{% from %}` are
 *    forbidden: a template must be self-contained, so nothing reads outside the
 *    three expected files (no loader is even installed). `range`/`cycler`/
 *    `joiner` globals are emptied, so a template can't do more than render the
 *    five variables.
 *  - The subject is cleaned before it becomes a mail header: all CR/LF are
 *    stripped (header-injection defense) and its length is capped.
 *
 * The templates come only from the instance operator — no web input can supply
 * or alter a template.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Cap on the rendered subject length (well within SMTP/MUA limits).
const SUBJECT_MAX = 250;

/** The five — and only five — variables exposed to every template. */
export interface MailContext {
  event_name: string;
  budget: string;
  giver_name: string; // the mail's recipient (the giver in the draw)
  receiver_name: string; // the person they must give to (the draw result)
  repo_url: string; // REPO_URL, usable if the operator wants a footer link
}

export interface RenderedMail {
  subject: string;
  text: string;
  /** Present only when a body.html.j2 template exists. */
  html?: string;
}

/**
 * A loaded + compiled template set, ready to render. `render` only ever needs
 * a {@link MailContext}; it never touches the filesystem.
 */
export interface MailTemplateSet {
  /** The resolved directory the templates were loaded from. */
  dir: string;
  /** True when a body.html.j2 was present (the mail will be multipart). */
  hasHtml: boolean;
  render(ctx: MailContext): RenderedMail;
}

/** Thrown at startup when a template cannot be loaded/compiled/validated. */
export class TemplateStartupError extends Error {}

// --- nunjucks runtime -----------------------------------------------------
// nunjucks is CommonJS. We take the real module object via `createRequire`,
// which is uniform across every runtime (vitest, tsx, plain `node dist/…`) —
// unlike a namespace `import * as` whose interop of CJS-only members
// (`parser`/`nodes`/`lib`) differs between bundlers and Node. The classes are
// also used here; types come from the typed `nunjucks` import above.
interface AjNode {
  findAll(type: object, results: object[]): void;
}
const requireModule = createRequire(import.meta.url);
const njkRuntime = requireModule('nunjucks') as {
  Environment: new (loader: null, opts: object) => NjkEnvironment;
  Template: new (
    src: string,
    env: NjkEnvironment,
    path: string,
    eagerCompile: boolean,
  ) => NjkTemplate;
  parser: { parse(src: string, ext?: unknown, opts?: unknown): AjNode };
  nodes: {
    Include: object;
    Extends: object;
    Import: object;
    FromImport: object;
  };
  lib: { _prettifyError(file: string, dev: boolean, err: unknown): Error };
};

// Template constructs that would read a file *outside* this template — all are
// forbidden so nothing escapes the three expected files.
const FORBIDDEN: [string, object][] = [
  ['{% include %}', njkRuntime.nodes.Include],
  ['{% extends %}', njkRuntime.nodes.Extends],
  ['{% import %}', njkRuntime.nodes.Import],
  ['{% from …import %}', njkRuntime.nodes.FromImport],
];

/** Resolve the template directory once: operator dir, else the bundled default. */
export function resolveTemplateDir(mailTemplateDir: string): string {
  const dir = mailTemplateDir.trim();
  if (dir !== '') return path.resolve(dir);
  // Bundled default, located relative to this module so it works both in dev
  // (…/templates/default) and in the image (/app/dist → /app/templates/default).
  return path.resolve(HERE, '..', 'templates', 'default');
}

function makeEnv(autoescape: boolean): NjkEnvironment {
  // No loader (nothing to load by name — we read the three files ourselves).
  // Strict: an unknown variable is a hard error, not an empty string.
  const env = new njkRuntime.Environment(null, {
    autoescape,
    throwOnUndefined: true,
    dev: false,
    trimBlocks: false,
    lstripBlocks: false,
  });
  // Drop the built-in range/cycler/joiner globals — a template only needs the
  // five provided variables. (Built-in *filters* stay available; that's fine
  // and expected, e.g. `| title`.)
  (env as unknown as { globals: Record<string, unknown> }).globals = {};
  return env;
}

/** Reject include/extends/import/from in the template source. */
function assertSelfContained(src: string, file: string): void {
  const ast = njkRuntime.parser.parse(src, undefined, {});
  for (const [label, nodeType] of FORBIDDEN) {
    const hits: object[] = [];
    ast.findAll(nodeType, hits);
    if (hits.length > 0) {
      throw new TemplateStartupError(
        `Template invalide : ${file} utilise ${label}, qui est interdit. ` +
          `Un template doit rester autonome (aucun include/extends/import hors ` +
          `des trois fichiers attendus).`,
      );
    }
  }
}

function describeError(file: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // nunjucks already embeds "file [Line X, Col Y]"; just ensure the name is in
  // there even for a bare error.
  return msg.includes(file) ? msg : `${file} : ${msg}`;
}

/**
 * Load, validate and compile a template directory. Throws
 * {@link TemplateStartupError} (naming file + line) on any problem. Called at
 * startup; the app refuses to start if it throws.
 */
export function loadMailTemplates(dir: string): MailTemplateSet {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new TemplateStartupError(
      `Dossier de template introuvable : ${dir} ` +
        `(MAIL_TEMPLATE_DIR). Il doit contenir subject.txt.j2 et body.txt.j2.`,
    );
  }

  const textEnv = makeEnv(false); // subject + plain text: no HTML escaping
  const htmlEnv = makeEnv(true); // HTML body: autoescape ON

  const read = (name: string): string => readFileSync(path.join(dir, name), 'utf8');

  // Compile one file. The EAGER compile runs first so a syntax error is
  // reported with its file AND line (nunjucks attaches "[Line X, Col Y]"). Only
  // then do the self-containment check (reject include/extends/import); the
  // template is already known to be syntactically valid, so that parse can't
  // itself throw on syntax.
  const compile = (file: string, env: NjkEnvironment): NjkTemplate => {
    const src = read(file);
    let tmpl: NjkTemplate;
    try {
      tmpl = new njkRuntime.Template(src, env, file, true);
    } catch (err) {
      if (err instanceof TemplateStartupError) throw err;
      // Syntax error, etc. — describeError guarantees the filename is present.
      throw new TemplateStartupError(
        `Template invalide : ${describeError(file, err)}`,
      );
    }
    // A forbidden include/extends/import produces its own specific message.
    assertSelfContained(src, file);
    return tmpl;
  };

  let subjectTmpl: NjkTemplate;
  let textTmpl: NjkTemplate;
  let htmlTmpl: NjkTemplate | null = null;

  try {
    if (!existsSync(path.join(dir, 'subject.txt.j2'))) {
      throw new TemplateStartupError(
        `Fichier manquant : ${path.join(dir, 'subject.txt.j2')} est requis.`,
      );
    }
    if (!existsSync(path.join(dir, 'body.txt.j2'))) {
      throw new TemplateStartupError(
        `Fichier manquant : ${path.join(dir, 'body.txt.j2')} est requis.`,
      );
    }
    subjectTmpl = compile('subject.txt.j2', textEnv);
    textTmpl = compile('body.txt.j2', textEnv);
    if (existsSync(path.join(dir, 'body.html.j2'))) {
      htmlTmpl = compile('body.html.j2', htmlEnv);
    }
  } catch (err) {
    if (err instanceof TemplateStartupError) throw err;
    // A read failure (e.g. permissions) on a specific file.
    const f = err instanceof Error ? err.message : String(err);
    throw new TemplateStartupError(`Erreur de lecture du template : ${f}`);
  }

  // Render once with dummy data to catch unknown variables (strict mode) and
  // confirm every template actually renders end-to-end. Dummy values only —
  // no real draw, no real participants.
  const dummy: MailContext = {
    event_name: 'dummy',
    budget: 'dummy',
    giver_name: 'dummy',
    receiver_name: 'dummy',
    repo_url: 'https://example.invalid',
  };
  const toValidate: [string, NjkTemplate][] = [
    ['subject.txt.j2', subjectTmpl],
    ['body.txt.j2', textTmpl],
  ];
  if (htmlTmpl) toValidate.push(['body.html.j2', htmlTmpl]);
  for (const [file, tmpl] of toValidate) {
    try {
      tmpl.render(dummy);
    } catch (err) {
      throw new TemplateStartupError(
        `Template invalide : ${describeError(file, err)} ` +
          `(une variable inconnue est une erreur : seules event_name, budget, ` +
          `giver_name, receiver_name et repo_url sont disponibles).`,
      );
    }
  }

  return {
    dir,
    hasHtml: htmlTmpl !== null,
    render(ctx: MailContext): RenderedMail {
      const rendered: RenderedMail = {
        subject: cleanSubject(subjectTmpl.render(ctx)),
        text: textTmpl.render(ctx),
      };
      if (htmlTmpl) rendered.html = htmlTmpl.render(ctx);
      return rendered;
    },
  };
}

/**
 * Strip CR/LF (header-injection defense) and cap the subject length. Newlines
 * are replaced with a single space (so text around an injected newline stays
 * readable) rather than deleted — either way, no CRLF survives to split a
 * header.
 */
export function cleanSubject(raw: string): string {
  let s = raw.replace(/[\r\n]+/g, ' ').trim();
  if (s.length > SUBJECT_MAX) s = s.slice(0, SUBJECT_MAX);
  return s;
}
