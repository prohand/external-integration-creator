// -----------------------------------------------------------------------------
// « Issues et PR » page, and its counter in the menu.
// -----------------------------------------------------------------------------

import { api, ask, emptyState, errorBox, extLink, h, icon, loading, navId, notify, notifyError, pageHead, setView, statTiles } from '../ui.js';
import { currentUser } from '../auth.js';
import { fmtTime, normalize } from './shared.js';

// « Issues et PR »: open issues and pull requests of the integrations (GitHub search, kept 5 minutes on the server).
// scope 'own' by default: my repositories, those in collaboration one choice away.
const threads = { data: null, kind: 'all', search: '', bots: false, scope: 'own' };

/** Waiting for an answer: a person's issue or pull request without any comment yet. */
const threadUnanswered = (t) => !t.bot && t.comments === 0;

export async function loadThreads({ refresh = false } = {}) {
  threads.data = await api(`threads${refresh ? '?refresh=1' : ''}`);
  renderThreadsBadge();
  return threads.data;
}

/** Forgets the list (logout, another user, read again). */
export function resetThreads() {
  threads.data = null;
  threads.search = '';
  renderThreadsBadge();
}

/** In the chosen repositories (Les miens / En collaboration / Tous). */
function threadInScope(t, scope = threads.scope) {
  if (scope === 'all') return true;
  const own = !threads.data?.owner || t.repo.split('/')[0].toLowerCase() === threads.data.owner.toLowerCase();
  return scope === 'own' ? own : !own;
}

/** Counter in the menu: what waits for an answer, in the chosen repositories. */
function renderThreadsBadge() {
  const badge = document.getElementById('threads-badge');
  if (!badge) return;
  const n = threads.data ? threads.data.items.filter((t) => threadInScope(t) && threadUnanswered(t)).length : 0;
  badge.hidden = !n;
  badge.textContent = n > 99 ? '99+' : String(n);
  badge.title = `${n} sans réponse`;
}

/** « il y a 3 j » */
function timeAgo(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `il y a ${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86400) return `il y a ${Math.round(s / 3600)} h`;
  if (s < 86400 * 60) return `il y a ${Math.round(s / 86400)} j`;
  return `il y a ${Math.round(s / (86400 * 30))} mois`;
}

function threadMatches(t, { ignoreKind = false } = {}) {
  if (!threads.bots && t.bot) return false;
  if (!threadInScope(t)) return false;
  if (!ignoreKind) {
    if (threads.kind === 'issue' && t.kind !== 'issue') return false;
    if (threads.kind === 'pr' && t.kind !== 'pr') return false;
    if (threads.kind === 'unanswered' && !threadUnanswered(t)) return false;
  }
  const q = normalize(threads.search.trim());
  return !q || [t.title, t.repo, t.displayName, t.author, ...t.labels.map((l) => l.name)].some((v) => normalize(v).includes(q));
}

/** « Demander à Claude »: an @claude comment on the issue or pull request (repositories with claude.yml). */
function askCell(t) {
  if (t.bot || !t.claude) return null;
  if (t.asked) return h('span', { class: 'badge thread-asked', title: `Demandé à Claude le ${new Date(t.asked).toLocaleString('fr-FR')}` }, 'Demandé à Claude');
  if (currentUser()?.role === 'viewer') return null;
  return h('button', {
    class: 'button small thread-ask',
    type: 'button',
    title: t.kind === 'pr'
      ? 'Claude relit cette pull request et dit ce qui va et ce qui ne va pas (il ne la fusionne pas)'
      : 'Claude répond à l’auteur ; pour un bug qu’il retrouve, il ouvre une pull request',
    onclick: async (e) => {
      const button = e.currentTarget;
      const what = t.kind === 'pr' ? 'relire cette pull request' : 'répondre à cette issue (et corriger si c’est un bug)';
      if (!(await ask(`Demander à Claude de ${what} ?\n${t.repo}#${t.number} : ${t.title}\nUn commentaire « @claude … » y est posté avec votre jeton GitHub ; Claude travaille sur l’abonnement du dépôt.`, { ok: 'Demander à Claude' }))) return;
      button.disabled = true;
      try {
        const done = await api('threads/ask', { method: 'POST', body: { integrationId: t.integrationId, number: t.number } });
        if (done.simulated) notify('Mode simulation : rien n’a été posté.', { tone: 'warn' });
        else {
          t.asked = done.at;
          notify('Demande envoyée à Claude : sa réponse arrivera sur GitHub.', { tone: 'ok' });
        }
        renderThreadsList();
      } catch (err) {
        notifyError(err.message);
        button.disabled = false;
      }
    },
  }, 'Demander à Claude');
}

function threadRow(t) {
  const kindLabel = t.kind === 'pr' ? (t.draft ? 'PR brouillon' : 'Pull request') : 'Issue';
  return h(
    'li',
    { class: `thread${threadUnanswered(t) ? ' is-unanswered' : ''}` },
    h('span', { class: `thread-kind thread-${t.kind}${t.draft ? ' is-draft' : ''}`, title: kindLabel }, t.kind === 'pr' ? 'PR' : 'Issue'),
    h(
      'div',
      { class: 'thread-main' },
      h('div', { class: 'thread-title' },
        extLink(t.url, t.title),
        ...t.labels.map((l) => {
          const badge = h('span', { class: 'badge thread-label' }, l.name);
          if (l.color) badge.style.setProperty('--label', `#${l.color}`); // CSSOM: allowed by the CSP (no style attribute)
          return badge;
        })),
      h('div', { class: 'thread-meta muted small' },
        h('a', { href: `#/suivi/${t.integrationId}` }, t.displayName),
        ` · ${t.repo}#${t.number} · ${t.author}${t.bot ? ' (robot)' : ''} · ${timeAgo(t.updatedAt)}`),
    ),
    askCell(t),
    h('span', { class: `thread-comments${t.comments ? '' : ' is-zero'}`, title: `${t.comments} commentaire${t.comments > 1 ? 's' : ''}` },
      icon('message', 14), String(t.comments)),
  );
}

function renderThreadsList() {
  const host = document.getElementById('threads-list');
  if (!host || !threads.data) return;
  const base = threads.data.items.filter((t) => threadMatches(t, { ignoreKind: true }));
  const counts = {
    all: base.length,
    issue: base.filter((t) => t.kind === 'issue').length,
    pr: base.filter((t) => t.kind === 'pr').length,
    unanswered: base.filter(threadUnanswered).length,
  };
  const tabs = document.getElementById('threads-tabs');
  if (tabs) {
    tabs.replaceChildren(
      ...[['all', 'Tout'], ['issue', 'Issues'], ['pr', 'Pull requests'], ['unanswered', 'Sans réponse']].map(([key, label]) =>
        h('button', {
          type: 'button',
          class: 'seg-item',
          'aria-pressed': String(threads.kind === key),
          onclick: () => {
            threads.kind = key;
            renderThreadsList();
          },
        }, label, h('span', { class: 'seg-count' }, String(counts[key]))),
      ),
    );
  }
  const shown = threads.data.items.filter((t) => threadMatches(t));
  host.replaceChildren(
    shown.length
      ? h('ul', { class: 'threads' }, shown.map(threadRow))
      : emptyState('inbox', 'Rien à afficher', threads.data.items.length ? 'Aucune issue ni pull request avec ces filtres.' : 'Aucune issue ni pull request ouverte sur vos intégrations.'),
  );
}

export async function showThreads() {
  const nav = navId();
  const refresh = h(
    'button',
    {
      class: 'button',
      type: 'button',
      onclick: async (e) => {
        const button = e.currentTarget;
        button.disabled = true;
        try {
          await loadThreads({ refresh: true });
          if (nav === navId()) showThreads();
        } catch (err) {
          notifyError(err.message);
          button.disabled = false;
        }
      },
    },
    icon('refresh'),
    'Actualiser',
  );
  const head = () =>
    pageHead({
      title: 'Issues et pull requests',
      intro: 'Les issues et pull requests ouvertes de vos intégrations (vos dépôts et ceux en collaboration). Lues avec la recherche GitHub, qui a son propre quota : la limite de 5 000 appels par heure n’est pas entamée.',
      actions: [refresh],
    });
  if (!threads.data) {
    setView(head(), loading('Lecture des issues et pull requests…'));
    try {
      await loadThreads();
    } catch (err) {
      if (nav === navId()) setView(head(), errorBox(err.message));
      return;
    }
    if (nav !== navId()) return; // another page opened meanwhile
  }
  const d = threads.data;
  const scoped = d.items.filter((t) => threadInScope(t));
  const people = scoped.filter((t) => !t.bot);
  const search = h('input', {
    type: 'search',
    placeholder: 'Rechercher (titre, dépôt, auteur, étiquette…)',
    'aria-label': 'Rechercher',
    value: threads.search,
    oninput: (e) => {
      threads.search = e.target.value;
      renderThreadsList();
    },
  });
  const select = (value, options, onchange, label) =>
    h('select', { 'aria-label': label, onchange: (e) => { onchange(e.target.value); renderThreadsList(); } },
      options.map(([v, text]) => h('option', { value: v, selected: v === value }, text)));
  setView(
    head(),
    d.warning ? h('div', { class: 'alert alert-warn' }, d.warning) : null,
    statTiles([
      { label: 'Issues ouvertes', value: String(people.filter((t) => t.kind === 'issue').length) },
      { label: 'Pull requests ouvertes', value: String(people.filter((t) => t.kind === 'pr').length) },
      { label: 'Sans réponse', value: String(scoped.filter(threadUnanswered).length), tone: scoped.some(threadUnanswered) ? 'warn' : 'ok' },
      { label: 'Robots (Dependabot…)', value: String(scoped.length - people.length) },
    ]),
    h('div', { class: 'toolbar threads-toolbar' },
      h('div', { id: 'threads-tabs', class: 'seg', role: 'group', 'aria-label': 'Type' }),
      search,
      h('select', {
        'aria-label': 'Dépôts',
        onchange: (e) => {
          threads.scope = e.target.value;
          renderThreadsBadge();
          showThreads(); // the tiles follow the chosen repositories too
        },
      }, [['own', 'Les miens'], ['shared', 'En collaboration'], ['all', 'Tous les dépôts']].map(([v, text]) =>
        h('option', { value: v, selected: v === threads.scope }, text))),
      select(threads.bots ? 'show' : 'hide', [['hide', 'Robots masqués'], ['show', 'Robots affichés']], (v) => { threads.bots = v === 'show'; }, 'Robots'),
    ),
    h('div', { id: 'threads-list', class: 'threads-box' }),
    h('p', { class: 'muted small' },
      `Lu à ${fmtTime(d.fetchedAt)} (gardé 5 minutes).`,
      d.partial ? ' Liste partielle : GitHub limite la recherche à 300 résultats par compte.' : '',
      d.hiddenTracking ? ` ${d.hiddenTracking} issue${d.hiddenTracking > 1 ? 's' : ''} de suivi de l’appli (demandes à Claude) non affichée${d.hiddenTracking > 1 ? 's' : ''}.` : ''),
  );
  renderThreadsList();
}
