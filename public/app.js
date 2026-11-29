// Secret Santa — single-page controller (vanilla JS).
//
// The form is the only state. After a successful draw the server stores the
// assignment under an unguessable id; the client keeps that id and only ever
// sends it back (plus, for retries, a subset of known emails). The attribution
// itself never round-trips, so this page cannot be used as an arbitrary relay.

import { parseCsv, normEmail } from './csv.js';

// ---- tiny helpers -------------------------------------------------------
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const show = (el) => el && el.classList.remove('hidden');
const hide = (el) => el && el.classList.add('hidden');

// ---- state --------------------------------------------------------------
const state = {
  config: null,
  drawId: null,
  dirtyAfterDraw: false,
  sentOkEmails: new Set(),
};

// ---- config bootstrap ---------------------------------------------------
async function init() {
  const res = await fetch('/api/config', { credentials: 'same-origin' });
  if (!res.ok) throw new Error('config indisponible');
  state.config = await res.json();

  const gitLink = $('#git-link');
  if (gitLink && state.config.repoUrl) gitLink.setAttribute('href', state.config.repoUrl);
  if (state.config.dryRun) show($('#dry-run-note'));

  if (state.config.locked) {
    show($('#auth'));
    $('#auth-form').addEventListener('submit', onAuthSubmit);
  } else {
    show($('#app'));
  }

  wire();
}

async function onAuthSubmit(e) {
  e.preventDefault();
  const errEl = $('#auth-error');
  errEl.textContent = '';
  const password = $('#password').value;
  try {
    const r = await api('/api/auth', { method: 'POST', body: { password } });
    if (r.ok) {
      hide($('#auth'));
      show($('#app'));
    } else {
      errEl.textContent = r.error || 'Échec.';
    }
  } catch {
    errEl.textContent = 'Une erreur est survenue.';
  }
}

// ---- generic fetch ------------------------------------------------------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && state.config?.locked) {
    show($('#auth'));
    hide($('#app'));
    window.location.reload();
    throw new Error('non authentifié');
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `Erreur ${res.status}`), { data, status: res.status });
  return data;
}

// ---- participant rows ---------------------------------------------------
const MIN = 3;
let idSeq = 0; // unique, monotonic — avoids duplicate DOM ids after removal

function readForm() {
  const name = $('#event-name').value.trim();
  const budget = $('#budget').value.trim();
  const participants = $$('#participants .person').map((row) => {
    const n = row.querySelector('.p-name');
    const e = row.querySelector('.p-email');
    return { name: n.value.trim(), email: e.value.trim() };
  });
  const exclusions = {};
  $$('#participants .person').forEach((row) => {
    const email = normEmail(row.querySelector('.p-email').value);
    const excluded = [...row.querySelectorAll('.pill[aria-pressed="true"]')].map((p) =>
      p.dataset.email
    );
    if (email && excluded.length) exclusions[email] = excluded;
  });
  return { name, budget, participants, exclusions };
}

function addPerson(prefill = {}) {
  const rows = $('#participants');
  const uid = ++idSeq; // unique DOM id, never reused

  const person = document.createElement('div');
  person.className = 'person';
  person.setAttribute('role', 'listitem');
  person.dataset.rowid = uid; // stable across reorders / removals
  person.innerHTML = `
    <div class="person-head">
      <span class="person-index" aria-hidden="true"></span>
      <button type="button" class="remove-btn" aria-label="Retirer ce participant">✕</button>
    </div>
    <div class="person-fields">
      <div class="field">
        <label class="sr-only" for="n-${uid}">Nom du participant</label>
        <input class="p-name" id="n-${uid}" type="text" placeholder="Nom" maxlength="80">
      </div>
      <div class="field">
        <label class="sr-only" for="e-${uid}">E-mail du participant</label>
        <input class="p-email" id="e-${uid}" type="email" placeholder="email@exemple.com" maxlength="254">
      </div>
    </div>
    <div class="exclusions" role="group"></div>
  `;
  person.querySelector('.remove-btn').addEventListener('click', () => {
    person.remove();
    onFormChanged();
  });
  person.querySelector('.p-name').value = prefill.name || '';
  person.querySelector('.p-email').value = prefill.email || '';
  [person.querySelector('.p-name'), person.querySelector('.p-email')].forEach((inp) => {
    inp.addEventListener('input', onFormChanged);
  });

  rows.appendChild(person);
  renumber();
  renderPills(currentExclusions());
  updateValidation();
}

// Set the visible 1-based index on each row (purely cosmetic).
function renumber() {
  $$('#participants .person').forEach((row, i) => {
    row.querySelector('.person-index').textContent = String(i + 1);
  });
}

function renderPills(activeExclusions) {
  const rows = $$('#participants .person');
  // Each person sees pills for every other participant, labelled by name (or
  // email if no name yet). Toggling updates the exclusion set. Because every
  // form change re-renders the pills, the active set is passed back in so a
  // freshly-clicked pill keeps its highlighted state (instead of resetting).
  const active = activeExclusions || new Map();
  rows.forEach((row) => {
    const box = row.querySelector('.exclusions');
    box.innerHTML = '';
    if (rows.length < 2) {
      box.innerHTML = '<span class="pill empty">ajoute d’autres participants…</span>';
      return;
    }
    rows.forEach((other) => {
      if (other === row) return;
      const otherName = other.querySelector('.p-name').value.trim();
      const otherEmail = normEmail(other.querySelector('.p-email').value);
      if (!otherEmail) return; // can't exclude someone without an email yet
      const label = otherName || otherEmail;
      const key = row.dataset.rowid + ':' + other.dataset.rowid; // stable key

      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'pill';
      pill.textContent = label;
      pill.dataset.email = otherEmail;
      pill.dataset.key = key;
      const pressed = active.has(key);
      pill.setAttribute('aria-pressed', pressed ? 'true' : 'false');
      pill.setAttribute('aria-label', `Exclure ${label} (ne pas offrir à ${label})`);
      pill.addEventListener('click', () => {
        const on = pill.getAttribute('aria-pressed') === 'true';
        pill.setAttribute('aria-pressed', on ? 'false' : 'true');
        onFormChanged();
      });
      box.appendChild(pill);
    });
  });
}

// Snapshot of currently-pressed pills, keyed by stable row/target ids, taken
// before a re-render wipes the DOM.
function currentExclusions() {
  const map = new Map();
  $$('#participants .pill[data-key][aria-pressed="true"]').forEach((p) => map.set(p.dataset.key, true));
  return map;
}

// ---- validation / invalidation -----------------------------------------
function validate() {
  const { name, budget, participants } = readForm();
  const errors = [];
  if (!name) errors.push('Le nom de l’événement est requis.');
  if (!budget) errors.push('Le budget est requis.');
  if (participants.length < MIN) errors.push(`Ajoute au moins ${MIN} participants.`);
  else {
    const seen = new Set();
    for (const p of participants) {
      if (!p.name) { errors.push('Chaque participant doit avoir un nom.'); break; }
      const e = normEmail(p.email);
      if (!e || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) {
        errors.push('Une adresse e-mail est invalide.');
        break;
      }
      if (seen.has(e)) { errors.push('Une adresse e-mail est en double.'); break; }
      seen.add(e);
    }
  }
  return errors;
}

function updateValidation() {
  const errors = validate();
  const drawBtn = $('#draw-btn');
  const minMsg = $('#min-msg');

  // The "minimum" hint is only meaningful before a result is shown.
  minMsg.classList.toggle('hidden', state.drawId ? true : errors.length === 0);

  // Draw / relaunch: enabled whenever the form is currently valid. When it's
  // disabled, explain why instead of leaving the user guessing.
  drawBtn.disabled = errors.length > 0;
  drawBtn.textContent = state.drawId ? 'Relancer le tirage' : 'Lancer le tirage';
  const reasonEl = $('#draw-reason');
  if (errors.length > 0) {
    reasonEl.textContent = errors[0];
    reasonEl.hidden = false;
  } else {
    reasonEl.hidden = true;
  }

  // Post-draw actions are only usable while the draw is still valid — i.e. the
  // form has not been modified since. Any edit disables them (see onFormChanged).
  const actionable = !!state.drawId && !state.dirtyAfterDraw;
  $('#results-btn').disabled = !actionable;
  $('#send-btn').disabled = !actionable;
  // "Refaire le tirage" works whenever the form is currently valid (a redo of a
  // stale draw after edits).
  $('#redo-btn').disabled = errors.length > 0;

  // The dirty notice is only relevant after a draw, while the form is stale.
  $('#dirty-note').classList.toggle('hidden', !(state.drawId && state.dirtyAfterDraw));
}

function onFormChanged() {
  renumber();
  renderPills(currentExclusions()); // preserve highlighted exclusions across the re-render
  // Any edit after a draw invalidates it.
  if (state.drawId) state.dirtyAfterDraw = true;
  updateValidation();
}

// ---- draw ---------------------------------------------------------------
async function onDraw() {
  const err = $('#draw-error');
  err.textContent = '';
  const { name, budget, participants, exclusions } = readForm();
  try {
    const data = await api('/api/draw', {
      method: 'POST',
      body: {
        event: { name, budget },
        participants,
        exclusions,
        noTwoCycles: $('#no-two-cycles').checked,
        hamiltonian: $('#hamiltonian').checked,
        // honeypot: always empty for a human
        website: '',
      },
    });
    state.drawId = data.drawId;
    state.dirtyAfterDraw = false;
    state.sentOkEmails = new Set();
    showResultUI();
  } catch (e) {
    err.textContent = e.message;
  }
}

function showResultUI() {
  hide($('#pre-actions'));
  show($('#post-actions'));
  hide($('#results-box'));
  hide($('#report-box'));
  $('#send-error').textContent = '';
  flashSuccess();
  // Critical: re-evaluate now that state.drawId is set (and the form is clean),
  // so "Voir les résultats" / "Envoyer les résultats" stop being disabled.
  updateValidation();
}

// Make the success line visibly re-appear (drops out, then pops back in) on
// every (re)draw, so a redraw is obvious to the user.
function flashSuccess() {
  const el = $('#draw-success');
  el.hidden = true;
  el.classList.remove('pop');
  requestAnimationFrame(() => {
    el.hidden = false;
    el.classList.add('pop');
  });
}

// ---- results -------------------------------------------------------------
async function onShowResults() {
  const box = $('#results-box');
  try {
    const data = await api(`/api/results?drawId=${encodeURIComponent(state.drawId)}`);
    box.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'pairs';
    wrap.setAttribute('role', 'list');
    data.rows.forEach((r) => {
      const div = document.createElement('div');
      div.className = 'pair';
      div.setAttribute('role', 'listitem');
      div.innerHTML = `
        <span class="from">${escape(r.giver)}</span>
        <span class="arrow" aria-hidden="true">→</span>
        <span class="to">${escape(r.receiver)}</span>
      `;
      wrap.appendChild(div);
    });
    box.appendChild(wrap);
    box.classList.remove('hidden');
  } catch (e) {
    box.innerHTML = `<p class="error">${escape(e.message)}</p>`;
    box.classList.remove('hidden');
  }
}

// ---- send ----------------------------------------------------------------
async function onSend() {
  // Confirm before actually emailing everyone.
  const count = $('#participants').children.length;
  const ok = window.confirm(
    `Envoyer le résultat par e-mail à ${count} personne(s) ?`
  );
  if (!ok) return;
  await doSend([]);
}

async function doSend(retryEmails) {
  const err = $('#send-error');
  err.textContent = '';
  try {
    const data = await api('/api/send', {
      method: 'POST',
      body: { drawId: state.drawId, retryEmails },
    });
    renderReport(data.report, data);
    if (data.allSent) {
      state.drawId = null; // draw consumed; buttons reset below
    }
  } catch (e) {
    err.textContent = e.message;
  }
}

function renderReport(report, { allSent }) {
  const box = $('#report-box');
  box.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'report';
  wrap.setAttribute('aria-live', 'polite');

  report.forEach((r) => {
    const row = document.createElement('div');
    row.className = 'report-row';
    row.innerHTML = `
      <span class="badge ${r.ok ? 'ok' : 'fail'}">${r.ok ? 'envoyé' : 'échec'}</span>
      <span class="who">${escape(r.name)}</span>
      <span class="reason">${r.ok ? '' : escape(r.reason || '')}</span>
    `;
    wrap.appendChild(row);
  });
  box.appendChild(wrap);
  box.classList.remove('hidden');

  const failures = report.filter((r) => !r.ok);
  if (failures.length > 0 && !allSent) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary';
    btn.style.marginTop = '12px';
    btn.textContent = `Relancer ${failures.length} échec(s)`;
    btn.addEventListener('click', () =>
      doSend(failures.map((f) => f.email))
    );
    box.appendChild(btn);
  }

  if (allSent) {
    // Every participant received their mail — the draw is done. Reset.
    const p = document.createElement('p');
    p.className = 'success';
    p.style.marginTop = '12px';
    p.textContent = '🎁 Tous les e-mails ont été envoyés.';
    box.appendChild(p);
    resetToIdle();
  }
}

function resetToIdle() {
  state.drawId = null;
  state.dirtyAfterDraw = false;
  hide($('#post-actions'));
  show($('#pre-actions'));
  $('#draw-error').textContent = '';
  updateValidation();
}

// ---- CSV import ----------------------------------------------------------
function onImportClick() {
  $('#file-input').click();
}

async function onFilePicked(e) {
  const errEl = $('#csv-error');
  errEl.textContent = '';
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  const result = parseCsv(text);
  if (result.errors) {
    errEl.textContent = result.errors.join(' ');
    e.target.value = '';
    return;
  }
  // Clear the list and pre-fill.
  $('#participants').innerHTML = '';
  result.participants.forEach((p) => addPerson(p));
  // Apply exclusions to the matching pills.
  Object.entries(result.exclusions).forEach(([email, list]) => {
    const row = [...$('#participants').children].find((row) =>
      normEmail(row.querySelector('.p-email').value) === normEmail(email)
    );
    if (!row) return;
    row.querySelectorAll('.pill').forEach((p) => {
      if (list.includes(p.dataset.email)) p.setAttribute('aria-pressed', 'true');
    });
  });
  onFormChanged();
  e.target.value = '';
  errEl.textContent = `✅ ${result.participants.length} participant(s) importé(s).`;
  setTimeout(() => { errEl.textContent = ''; }, 4000);
}

// ---- misc ---------------------------------------------------------------
function escape(s) {
  const div = document.createElement('div');
  div.textContent = s == null ? '' : String(s);
  return div.innerHTML;
}

function wire() {
  $('#event-name').addEventListener('input', onFormChanged);
  $('#budget').addEventListener('input', onFormChanged);

  // Forcing a Hamiltonian cycle already forbids short cycles, so reflect that:
  // turning it on also switches on "Interdire les cycles courts".
  $('#hamiltonian').addEventListener('change', (e) => {
    if (e.target.checked) $('#no-two-cycles').checked = true;
    onFormChanged();
  });
  $('#no-two-cycles').addEventListener('change', onFormChanged);

  $('#add-btn').addEventListener('click', () => addPerson());
  $('#draw-btn').addEventListener('click', onDraw);
  $('#import-btn').addEventListener('click', onImportClick);
  $('#file-input').addEventListener('change', onFilePicked);
  $('#results-btn').addEventListener('click', onShowResults);
  $('#send-btn').addEventListener('click', onSend);
  $('#redo-btn').addEventListener('click', onDraw);

  // Start with a few empty rows.
  addPerson();
  addPerson();
  addPerson();
  updateValidation();
}

init().catch((err) => {
  console.error('init failed', err);
});
