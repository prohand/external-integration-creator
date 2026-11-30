// -----------------------------------------------------------------------------
// State of GitHub and Claude (their status pages, read by the server): a line in
// the left menu on every page, and what the other pages say when it goes wrong.
// -----------------------------------------------------------------------------

import { api, h, isLoggedOut } from '../ui.js';
import { state } from './shared.js';

const NAMES = { github: 'GitHub', claude: 'Claude' };
const STATUS_TEXT = {
  operational: 'normal',
  under_maintenance: 'maintenance',
  incident: 'incident en cours',
  degraded_performance: 'ralenti',
  partial_outage: 'panne partielle',
  major_outage: 'panne',
  unknown: 'état inconnu',
};
const TONE = {
  operational: 'ok',
  under_maintenance: 'info',
  incident: 'warn',
  degraded_performance: 'warn',
  partial_outage: 'error',
  major_outage: 'error',
  unknown: 'unknown',
};
const REFRESH_MS = 5 * 60_000;
const listeners = new Set();
let timer = null;

/** Problems of a service (null when all is well, or when not known). */
export function serviceProblem(key) {
  const s = state.services?.[key];
  if (!s || ['operational', 'unknown'].includes(s.level)) return null;
  const broken = s.components.filter((c) => c.status !== 'operational').map((c) => `${c.name} : ${STATUS_TEXT[c.status] ?? c.status}`);
  return {
    name: NAMES[key],
    level: s.level,
    tone: TONE[s.level],
    text: STATUS_TEXT[s.level],
    url: s.incidents[0]?.url ?? s.url,
    details: [...broken, ...s.incidents.map((i) => i.name)].join(' · '),
  };
}

/** Called again after each read (the pages that show a problem redraw it). */
export function onServices(fn) {
  listeners.add(fn);
}

function render() {
  const host = document.getElementById('services');
  if (!host) return;
  const s = state.services;
  if (!s) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  host.replaceChildren(
    ...['github', 'claude'].map((key) => {
      const one = s[key];
      const problem = serviceProblem(key);
      const title = one.level === 'unknown'
        ? `${NAMES[key]} : page d’état injoignable${one.error ? ` (${one.error})` : ''}`
        : problem
          ? `${NAMES[key]} : ${problem.details || problem.text}. Cliquez pour voir la page d’état.`
          : `${NAMES[key]} : tout fonctionne (${one.components.map((c) => c.name).join(', ')}).`;
      return h('a', { class: `service service-${TONE[one.level]}`, href: problem?.url ?? one.url, target: '_blank', rel: 'noopener noreferrer', title },
        h('span', { class: 'service-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'service-name' }, NAMES[key]),
        problem ? h('span', { class: 'service-text' }, problem.text) : h('span', { class: 'visually-hidden' }, ` ${STATUS_TEXT[one.level]}`));
    }),
  );
}

/** Reads the state now, then every 5 minutes. */
export async function loadServices() {
  if (isLoggedOut()) return; // read again at the next login
  try {
    state.services = await api('services');
  } catch {
    // the app itself out of reach: the next read says it
  }
  if (isLoggedOut()) return;
  render();
  for (const fn of listeners) fn();
  clearTimeout(timer);
  timer = setTimeout(loadServices, REFRESH_MS);
}
