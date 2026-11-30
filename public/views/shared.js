// -----------------------------------------------------------------------------
// Shared by the screens: the state of the page, the small per-browser
// preferences, labels and badges used by several views.
// -----------------------------------------------------------------------------

import { extLink, h } from '../ui.js';

export const state = {
  status: null,
  dashboard: null,
  search: '',
  category: '',
  limits: { free: 60, progress: 60, exists: 60 },
  selection: new Map(), // ideas chosen for a batch: key -> name
  showExists: readPref('showExists') === '1', // « Existe » column folded by default
  showHidden: readPref('showHidden') === '1', // ideas put aside with « Masquer »
};

/** Small per-browser preferences (folded panels…); never required. */
export function readPref(key) {
  try {
    return localStorage.getItem(`eic:${key}`);
  } catch {
    return null;
  }
}

export function writePref(key, value) {
  try {
    localStorage.setItem(`eic:${key}`, value);
  } catch {
    /* private window: not kept */
  }
}

export const BATCH_MAX = 10;

// --- helpers -----------------------------------------------------------------

export function normalize(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

export function categoryLabel(key) {
  return state.status?.categories.find((c) => c.key === key)?.label ?? key;
}

// --- shared bits for the next screens ---------------------------------------------

function slugify(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}

export function defaultRepoName(name) {
  const slug = slugify(name).replace(/^gladys-/, '');
  return slug ? `gladys-${slug}` : '';
}

const STEP_LABELS = {
  todo: 'À faire',
  running: 'En cours',
  done: 'Fait',
  warning: 'Attention',
  error: 'Erreur',
  skipped: 'Sautée',
};

export const OVERALL_LABELS = {
  running: 'En cours',
  done: 'Terminé',
  warning: 'Terminé avec avertissements',
  error: 'Erreur',
  todo: 'Incomplet',
};

/**
 * Where an integration really is: the launch (repository, issue…) is only the
 * start; after it come Claude's development, then the publication.
 */
export function phaseBadge(integ) {
  const launch = integ.status;
  if (launch === 'running') return h('span', { class: 'badge st st-running' }, 'Lancement en cours');
  if (launch === 'error') return h('span', { class: 'badge st st-error' }, 'Erreur au lancement');
  if (!['done', 'warning'].includes(launch)) return statusBadge(launch, OVERALL_LABELS);
  const publish = integ.publish?.status;
  if (publish === 'running') return h('span', { class: 'badge st st-running' }, 'Publication en cours');
  if (publish === 'error') return h('span', { class: 'badge st st-error' }, 'Erreur de publication');
  if (integ.release) return h('span', { class: 'badge st st-done' }, `Publiée v${integ.release.version}`);
  if (integ.simulate) return h('span', { class: 'badge st st-done' }, 'Lancement terminé');
  return h('span', { class: 'badge st st-running', title: 'Lancement terminé ; Claude développe l’intégration, puis vient la publication' }, 'En développement');
}

export function statusBadge(status, labels = STEP_LABELS) {
  return h('span', { class: `badge st st-${status}` }, labels[status] ?? status);
}

export function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export function fmtTime(iso) {
  return iso ? new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
}

const CHECK_ICONS = { true: '✓', false: '✗', null: '?' };

export function renderChecks(checks) {
  return h(
    'ul',
    { class: 'checks' },
    checks.map((c) =>
      h(
        'li',
        { class: `check check-${c.warn ? 'warn' : c.ok === true ? 'ok' : c.ok === false ? 'ko' : 'unknown'}` },
        h('span', { class: 'check-icon', 'aria-hidden': 'true' }, c.warn ? '!' : CHECK_ICONS[String(c.ok)]),
        h('strong', {}, c.label),
        ' ',
        h('span', {}, c.message),
        c.link ? [' ', extLink(c.link, 'voir')] : null,
        c.notes?.length
          ? h(
              'ul',
              { class: 'check-notes' },
              c.notes.map((n) => h('li', { class: 'small' }, n.text, ' ', n.link ? extLink(n.link, 'lire') : null)),
            )
          : null,
      ),
    ),
  );
}
