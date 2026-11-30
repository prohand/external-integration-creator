// -----------------------------------------------------------------------------
// External Integration Studio — browser side. Plain JavaScript, no build step.
// Every text coming from the tracker, the forum or GitHub is inserted with
// textContent (see `h()`), never with innerHTML.
// -----------------------------------------------------------------------------

import { api, ask, emptyState, errorBox, extLink, field, formatDate, h, icon, loading, notify, notifyError, pageHead, setView, statTiles } from './ui.js';
import { authDisabled, authStart, claudeGenerator, claudeTester, showAccount, showUsers, currentUser, isAdmin } from './auth.js';
import { forumAccount } from './forum-account.js';

const state = {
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
function readPref(key) {
  try {
    return localStorage.getItem(`eic:${key}`);
  } catch {
    return null;
  }
}

function writePref(key, value) {
  try {
    localStorage.setItem(`eic:${key}`, value);
  } catch {
    /* private window: not kept */
  }
}

/** Left menu (computer): folded to its icons, or open. Remembered in this browser. */
function setupNavFold() {
  const button = document.getElementById('nav-fold');
  if (!button) return;
  const apply = (folded) => {
    document.body.classList.toggle('nav-folded', folded);
    const label = folded ? 'Déplier le menu' : 'Replier le menu';
    button.setAttribute('aria-expanded', String(!folded));
    button.setAttribute('aria-label', label);
    button.title = label;
  };
  apply(readPref('navFolded') === '1');
  button.addEventListener('click', () => {
    const folded = !document.body.classList.contains('nav-folded');
    apply(folded);
    writePref('navFolded', folded ? '1' : '0');
  });
}
setupNavFold();

const BATCH_MAX = 10;

// --- helpers -----------------------------------------------------------------

function normalize(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

function categoryLabel(key) {
  return state.status?.categories.find((c) => c.key === key)?.label ?? key;
}

// --- dashboard -----------------------------------------------------------------

// The ideas you can launch first, the existing ones last (folded: nothing to do there).
const COLUMNS = [
  { key: 'free', title: 'Libre', hint: 'Personne ne travaille dessus' },
  { key: 'progress', title: 'En cours', hint: 'Quelqu’un travaille dessus' },
  { key: 'exists', title: 'Existe', hint: 'Publiée, native ou déjà dans le store' },
];

const PRIO_RANK = { P1: 1, P2: 2, P3: 3, P4: 4 };

/** Put aside with « Masquer » (per account, see /api/ideas/hidden). */
function isHidden(item) {
  return Boolean(state.dashboard?.hidden?.includes(item.key));
}

function matches(item) {
  if (!state.showHidden && isHidden(item)) return false;
  if (state.category && !item.categories?.includes(state.category)) return false;
  if (!state.search) return true;
  const haystack = normalize(
    [item.name, item.gladysName, item.description, item.repo, item.author, item.rawCategory].join(' '),
  );
  return normalize(state.search)
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

function sortItems(key, items) {
  if (key !== 'free') return items;
  return [...items].sort(
    (a, b) =>
      (PRIO_RANK[a.prio] ?? 9) - (PRIO_RANK[b.prio] ?? 9) ||
      (b.installs ?? 0) - (a.installs ?? 0) ||
      a.name.localeCompare(b.name, 'fr'),
  );
}

function renderCard(item, column) {
  const links = [];
  if (item.docUrl) links.push(extLink(item.docUrl, 'Doc HA'));
  if (item.repo) links.push(extLink(`https://github.com/${item.repo}`, item.repo));

  const hidden = isHidden(item);
  const hideButton =
    column === 'free' || hidden
      ? h(
          'button',
          {
            class: 'button small button-ghost',
            type: 'button',
            title: hidden ? 'Remettre cette idée dans la liste' : 'Mettre cette idée de côté (Bluetooth, WebRTC… pas pour maintenant). Bouton « Masquées » pour la revoir.',
            onclick: (e) => hideIdeas([item.key], !hidden, e.currentTarget, item.name),
          },
          hidden ? 'Réafficher' : 'Masquer',
        )
      : null;
  return h(
    'article',
    { class: `card card-${column}${state.selection.has(item.key) ? ' card-picked' : ''}${hidden ? ' card-hidden' : ''}` },
    h(
      'div',
      { class: 'card-head' },
      h('h3', {}, item.name),
      item.prio ? h('span', { class: 'badge', title: 'Priorité dans le tracker' }, item.prio) : null,
      column === 'free'
        ? h('label', { class: 'card-pick', title: 'Ajouter au lot' },
            h('input', {
              type: 'checkbox',
              checked: state.selection.has(item.key),
              'aria-label': `Ajouter ${item.name} au lot`,
              onchange: (e) => {
                if (e.target.checked && state.selection.size >= BATCH_MAX) {
                  e.target.checked = false;
                  notify(`${BATCH_MAX} idées au plus par lot.`, { tone: 'warn' });
                  return;
                }
                if (e.target.checked) state.selection.set(item.key, item.name);
                else state.selection.delete(item.key);
                e.target.closest('.card').classList.toggle('card-picked', e.target.checked);
                renderBatchBar();
              },
            }),
            h('span', { class: 'small' }, 'Ajouter au lot'))
        : null,
    ),
    h(
      'div',
      { class: 'card-tags' },
      h(
        'span',
        { class: `badge status${item.unknownStatus ? ' badge-warn' : ''}`, title: item.unknownStatus ? 'Statut inconnu de l’appli' : null },
        item.status,
      ),
      hidden ? h('span', { class: 'badge badge-warn' }, 'Masquée') : null,
      item.reservedLocally ? h('span', { class: 'badge badge-info' }, 'Réservée ici') : null,
      (item.categories ?? []).map((c) => h('span', { class: 'badge badge-cat' }, categoryLabel(c))),
      item.noHardware ? h('span', { class: 'badge' }, 'Sans matériel') : null,
      item.access ? h('span', { class: 'badge' }, item.access) : null,
    ),
    item.description ? h('p', { class: 'card-desc' }, item.description) : null,
    item.gladysName && item.gladysName !== item.name
      ? h('p', { class: 'muted small' }, `Côté Gladys : ${item.gladysName}${item.author ? ` (par ${item.author})` : ''}`)
      : item.author
        ? h('p', { class: 'muted small' }, `Par ${item.author}`)
        : null,
    (item.notes ?? []).map((note) => h('p', { class: 'note small' }, h('span', { class: 'note-icon', 'aria-hidden': 'true' }, '⚠'), note)),
    h(
      'div',
      { class: 'card-foot' },
      h('span', { class: 'card-links' }, links),
      column === 'free'
        ? h(
            'span',
            { class: 'card-actions' },
            hideButton,
            h('a', { class: 'small', href: `#/lancer/${encodeURIComponent(item.key)}` }, 'Personnaliser…'),
            h('button', { class: 'button button-primary', type: 'button', onclick: (e) => quickLaunch(item, e.currentTarget) }, 'Lancer'),
          )
        : hideButton
          ? h('span', { class: 'card-actions' }, hideButton)
          : null,
    ),
  );
}

/** « Masquer » / « Réafficher » one idea or several (kept on the server, per account). */
async function hideIdeas(keys, hide, button, name) {
  if (button) button.disabled = true;
  try {
    const { hidden } = await api('ideas/hidden', { method: 'PUT', body: { keys, hidden: hide } });
    state.dashboard.hidden = hidden;
    if (hide) {
      for (const k of keys) state.selection.delete(k);
      renderBatchBar();
    }
    renderColumns();
    if (hide) {
      const many = keys.length > 1;
      notify(`${many ? `${keys.length} idées masquées.` : `« ${name} » masquée.`}\nBouton « Masquées » en haut pour ${many ? 'les' : 'la'} revoir.`, { tone: 'ok' });
    }
  } catch (err) {
    notifyError(err.message);
    if (button) button.disabled = false;
  }
}

/** Above the columns: show the hidden ideas again, or hide all the free ideas of a search. */
function renderHiddenTools() {
  const host = document.getElementById('hidden-tools');
  const data = state.dashboard;
  if (!host || !data) return;
  const count = data.hidden?.length ?? 0;
  const filtering = Boolean(state.search.trim() || state.category);
  const free = filtering ? data.columns.free.filter((item) => matches(item) && !isHidden(item)) : [];
  // replaceChildren() would write « null »: empty parts dropped first.
  const parts = [
    count
      ? h(
          'button',
          {
            class: `button small${state.showHidden ? ' button-primary' : ' button-ghost'}`,
            type: 'button',
            'aria-pressed': String(state.showHidden),
            title: state.showHidden ? 'Ne plus montrer les idées masquées' : 'Montrer aussi les idées masquées',
            onclick: () => {
              state.showHidden = !state.showHidden;
              writePref('showHidden', state.showHidden ? '1' : '0');
              renderColumns();
            },
          },
          `Masquées (${count})`,
        )
      : null,
    free.length
      ? h(
          'button',
          {
            class: 'button small button-ghost',
            type: 'button',
            title: 'Masque toutes les idées « Libre » de cette recherche (Bluetooth, WebRTC…)',
            onclick: async (e) => {
              const n = free.length;
              if (!(await ask(`Masquer ${n > 1 ? `les ${n} idées « Libre »` : 'l’idée « Libre »'} de cette recherche ?`, { ok: 'Masquer' }))) return;
              await hideIdeas(free.map((item) => item.key), true, e.currentTarget);
            },
          },
          free.length > 1 ? `Masquer ces ${free.length} idées` : 'Masquer cette idée',
        )
      : null,
  ];
  host.replaceChildren(...parts.filter(Boolean));
}

/** One click: everything is filled from the tracker, one confirmation. */
async function quickLaunch(item, button) {
  const s = state.status;
  const simulated = s.dryRun || !s.realLaunch;
  if (!simulated && !s.owner) {
    notify('Réglez d’abord un jeton GitHub (le vôtre dans « Mon compte », ou le jeton commun dans « Réglages ») et le compte cible.');
    return;
  }
  const repo = `${s.owner ?? 'votre-compte'}/${defaultRepoName(item.name)}`;
  const message = simulated
    ? `Simuler le lancement de « ${item.name} » ? Rien ne sera créé.`
    : `Lancer « ${item.name} » ?\n\nLe dépôt public ${repo} va être créé sur GitHub, avec son issue de suivi` +
      `${s.claudeTokenSet ? `, et Claude se met au travail (${s.claudeTokenSource === 'personal' ? 'votre abonnement Claude' : 'jeton Claude commun'})` : ''}.\n\nTout est rempli depuis le tracker ; Claude rédige ensuite les descriptions.`;
  if (!(await ask(message, { ok: simulated ? 'Simuler' : 'Lancer' }))) return;
  button.disabled = true;
  try {
    const launch = await api('launches/quick', { method: 'POST', body: { ideaKey: item.key } });
    state.dashboard = null;
    location.hash = `#/suivi/${launch.id}`;
  } catch (err) {
    notifyError(err.message);
    button.disabled = false;
  }
}

function renderColumns() {
  const data = state.dashboard;
  const host = document.getElementById('columns');
  if (!host || !data) return;
  renderHiddenTools();
  host.replaceChildren(
    ...COLUMNS.map(({ key, title, hint }) => {
      const all = data.columns[key];
      const filtered = sortItems(key, all.filter(matches));
      const shown = filtered.slice(0, state.limits[key]);
      const count = filtered.length === all.length ? `${all.length}` : `${filtered.length} / ${all.length}`;
      // « Existe »: folded unless opened (or a search is typed).
      const folded = key === 'exists' && !state.showExists && !state.search.trim();
      const toggle =
        key === 'exists'
          ? h(
              'button',
              {
                class: 'button small button-ghost',
                type: 'button',
                'aria-expanded': String(!folded),
                onclick: () => {
                  state.showExists = !state.showExists;
                  writePref('showExists', state.showExists ? '1' : '0');
                  renderColumns();
                },
              },
              folded ? 'Afficher' : 'Replier',
            )
          : null;
      if (folded) {
        return h(
          'section',
          { class: `column column-${key} is-folded`, 'aria-label': title },
          h('header', { class: 'column-head' }, h('h2', {}, title), h('span', { class: 'counter' }, count), toggle),
          h('p', { class: 'muted small' }, `${hint}\u00a0: rien à lancer ici.`),
        );
      }
      return h(
        'section',
        { class: `column column-${key}`, 'aria-label': title },
        h('header', { class: 'column-head' }, h('h2', {}, title), h('span', { class: 'counter' }, count), toggle),
        h('p', { class: 'muted small' }, hint),
        shown.length ? shown.map((item) => renderCard(item, key)) : h('p', { class: 'muted' }, 'Aucun résultat.'),
        filtered.length > shown.length
          ? h(
              'button',
              {
                class: 'button',
                type: 'button',
                onclick: () => {
                  state.limits[key] += 60;
                  renderColumns();
                },
              },
              `Afficher plus (${filtered.length - shown.length} restantes)`,
            )
          : null,
      );
    }),
  );
}

function renderDashboard() {
  const data = state.dashboard;
  const categories = state.status?.categories ?? [];

  const search = h('input', {
    type: 'search',
    placeholder: 'Rechercher (nom, description, dépôt…)',
    value: state.search,
    'aria-label': 'Rechercher',
    oninput: (e) => {
      state.search = e.target.value;
      resetLimits();
      renderColumns();
    },
  });

  const select = h(
    'select',
    {
      'aria-label': 'Catégorie',
      onchange: (e) => {
        state.category = e.target.value;
        resetLimits();
        renderColumns();
      },
    },
    h('option', { value: '' }, 'Toutes les catégories'),
    categories.map((c) => h('option', { value: c.key, selected: state.category === c.key }, c.label)),
  );

  const refresh = h(
    'button',
    {
      class: 'button',
      type: 'button',
      onclick: async (e) => {
        e.target.disabled = true;
        e.target.textContent = 'Actualisation…';
        try {
          state.dashboard = await api('refresh', { method: 'POST' });
          renderDashboard();
        } catch (err) {
          setView(errorBox(err.message));
        }
      },
    },
    'Actualiser',
  );

  const totals = h(
    'p',
    { class: 'totals' },
    COLUMNS.map(({ key, title }) => h('span', { class: `total total-${key}` }, h('strong', {}, data.counts[key]), ` ${title.toLowerCase()}`)),
  );

  setView(
    pageHead({
      title: 'Tableau de bord',
      intro: 'Choisissez une idée « Libre » et lancez-la. Les idées d’intégrations externes pour Gladys sont classées par état.',
    }),
    h(
      'div',
      { class: 'toolbar' },
      search,
      select,
      refresh,
      h('span', { id: 'hidden-tools', class: 'hidden-tools' }),
      h('span', { class: 'muted small' }, `Tracker lu le ${formatDate(data.fetchedAt)}`),
    ),
    data.warning ? h('div', { class: 'alert alert-warn' }, data.warning) : null,
    totals,
    // Above the columns, stuck to the top while scrolling: always in sight.
    h('div', { id: 'batch-bar' }),
    h('div', { id: 'columns', class: 'columns' }),
  );
  renderColumns();
  renderBatchBar();
}

/** Bar shown while ideas are chosen: launch them together. */
function renderBatchBar() {
  const host = document.getElementById('batch-bar');
  if (!host) return;
  const n = state.selection.size;
  if (!n) {
    host.replaceChildren();
    return;
  }
  const s = state.status;
  const simulated = s.dryRun || !s.realLaunch;
  const announce = h('input', { type: 'checkbox', checked: !simulated && s.forumAnnounce !== 'manual', disabled: simulated });
  const claude = h('input', { type: 'checkbox', checked: s.claudeTokenSet, disabled: !s.claudeTokenSet });
  const launch = h('button', {
    class: 'button button-primary',
    type: 'button',
    disabled: n < 2,
    onclick: async (e) => {
      const names = [...state.selection.values()];
      const message = simulated
        ? `Simuler le lancement de ${n} intégrations ?\n\n- ${names.join('\n- ')}\n\nRien ne sera créé.`
        : `Lancer ${n} intégrations ?\n\n- ${names.join('\n- ')}\n\n${n} dépôts publics seront créés sur ${s.owner ?? '?'}, l’un après l’autre.` +
          `${announce.checked ? '\nAvant les lancements, un seul message « Je prends : » est posté sur le forum avec la liste (noms vérifiés d’abord).' : ''}` +
          `${claude.checked ? `\n\nClaude travaillera sur les ${n} dépôts en même temps : cela consomme vite les limites de l’abonnement.` : ''}`;
      const launchButton = e.currentTarget;
      if (!(await ask(message, { ok: `Lancer les ${n}` }))) return;
      launchButton.disabled = true;
      try {
        const batch = await api('batches', {
          method: 'POST',
          body: { ideaKeys: [...state.selection.keys()], simulate: simulated, announce: announce.checked, claude: claude.checked },
        });
        state.selection.clear();
        state.dashboard = null;
        location.hash = `#/lot/${batch.id}`;
      } catch (err) {
        notifyError(err.message);
        launchButton.disabled = false;
      }
    },
  }, n < 2 ? 'Choisissez au moins 2 idées' : `Lancer le lot (${n})`);
  host.replaceChildren(
    h('div', { class: 'batch-bar' },
      h('div', { class: 'batch-bar-main' },
        h('strong', {}, `${n} idée${n > 1 ? 's' : ''} dans le lot`),
        h('span', { class: 'muted small' }, [...state.selection.values()].join(', ')),
      ),
      h('label', { class: 'check-line small' }, announce, ' Un message « Je prends : » sur le forum avant les lancements'),
      h('label', { class: 'check-line small' }, claude, ' Confier à Claude'),
      h('button', {
        class: 'button small',
        type: 'button',
        onclick: () => {
          state.selection.clear();
          renderColumns();
          renderBatchBar();
        },
      }, 'Vider'),
      launch,
    ),
  );
}



function resetLimits() {
  state.limits = { free: 60, progress: 60, exists: 60 };
}

async function showDashboard() {
  if (!state.dashboard) {
    setView(h('p', { class: 'muted' }, 'Lecture du tracker…'));
    try {
      state.dashboard = await api('dashboard');
    } catch (err) {
      setView(
        errorBox(err.message),
        h('button', { class: 'button', type: 'button', onclick: showDashboard }, 'Réessayer'),
      );
      return;
    }
  }
  renderDashboard();
}

// --- shared bits for the next screens ---------------------------------------------

let stream = null; // EventSource of the follow screen
let devStream = null; // EventSource of the "Développement" tab
let devWanted = null; // integration of the "Développement" tab shown (stream cut while the page is hidden)

function closeDevStream({ keep = false } = {}) {
  if (!keep) devWanted = null;
  if (devStream) {
    devStream.close();
    devStream = null;
  }
}

function closeStream() {
  if (stream) {
    stream.close();
    stream = null;
  }
  closeDevStream();
}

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

function defaultRepoName(name) {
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

const OVERALL_LABELS = {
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
function phaseBadge(integ) {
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

function statusBadge(status, labels = STEP_LABELS) {
  return h('span', { class: `badge st st-${status}` }, labels[status] ?? status);
}

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

const CHECK_ICONS = { true: '✓', false: '✗', null: '?' };

function renderChecks(checks) {
  return h(
    'ul',
    { class: 'checks' },
    checks.map((c) =>
      h(
        'li',
        { class: `check check-${c.ok === true ? 'ok' : c.ok === false ? 'ko' : 'unknown'}` },
        h('span', { class: 'check-icon', 'aria-hidden': 'true' }, CHECK_ICONS[String(c.ok)]),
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

// --- launch form ---------------------------------------------------------------------

const LANGS = [
  { key: 'fr', label: 'Français' },
  { key: 'en', label: 'Anglais' },
  { key: 'de', label: 'Allemand' },
  { key: 'es', label: 'Espagnol' },
];

async function showLaunch(key) {
  closeStream();
  setView(loading('Préparation du formulaire…'));
  let prefill;
  try {
    prefill = await api(`prefill?idea=${encodeURIComponent(key)}`);
  } catch (err) {
    setView(errorBox(err.message));
    return;
  }
  const s = state.status;
  const form = {
    displayName: prefill.displayName,
    repoName: prefill.repoName,
    repoEdited: false,
    description: { ...prefill.description },
    categories: new Set(prefill.categories),
    keywords: prefill.keywords.join(', '),
    spec: prefill.spec ?? '',
    actions: Object.fromEntries(s.options.map((o) => [o.key, o.default !== false])),
    referenceRepo: s.referenceRepo ?? '',
    simulate: s.dryRun || !s.realLaunch,
  };
  if (!s.claudeTokenSet) form.actions.claude = false;

  const errors = {};
  const errorEl = (name) => {
    errors[name] = h('span', { class: 'field-error', role: 'alert' });
    return errors[name];
  };
  const showErrors = (details = {}) => {
    for (const [name, el] of Object.entries(errors)) el.textContent = details[name] ?? '';
    // An error in a folded field: unfold the "Avancé" block.
    if (Object.keys(details).some((k) => k !== 'displayName' && k !== 'repoName')) advanced.open = true;
  };

  // Name + repository + live check.
  const owner = prefill.owner;
  const preview = h('div', { class: 'preview' });
  const checkBox = h('div', { class: 'check-box' }, loading('Vérification du nom…'));
  // State of the name next to the preview: ✓ free, ✗ taken, … being checked.
  let nameState = { tone: 'wait', text: 'Vérification…' };
  const renderPreview = () => {
    const repo = form.repoName || '…';
    preview.replaceChildren(
      owner
        ? h(
            'div',
            { class: 'preview-card' },
            h('span', { class: `name-state name-${nameState.tone}` }, nameState.text),
            h(
              'dl',
              { class: 'facts' },
              h('dt', {}, 'Dépôt'),
              h('dd', {}, h('code', {}, `github.com/${owner}/${repo}`)),
              h('dt', {}, 'Image'),
              h('dd', {}, h('code', {}, `ghcr.io/${owner}/${repo}:1.0.0`.toLowerCase())),
            ),
          )
        : h(
            'p',
            { class: 'alert alert-warn' },
            'Compte GitHub cible inconnu : réglez-le dans ',
            h('a', { href: '#/reglages' }, 'Réglages'),
            '.',
          ),
    );
  };
  let checkSeq = 0;
  const runCheck = debounce(async () => {
    const seq = ++checkSeq;
    const setState = (tone, text) => {
      nameState = { tone, text };
      renderPreview();
    };
    if (!form.displayName.trim() || !form.repoName.trim()) {
      setState('wait', 'Saisissez un nom');
      checkBox.replaceChildren(h('p', { class: 'muted' }, 'Saisissez un nom.'));
      return;
    }
    setState('wait', 'Vérification…');
    checkBox.replaceChildren(loading('Vérification du nom…'));
    try {
      const params = new URLSearchParams({ displayName: form.displayName, repoName: form.repoName, ideaKey: key });
      const report = await api(`check-name?${params}`);
      if (seq !== checkSeq) return;
      if (report.conflicts) setState('bad', '✗ Nom déjà pris');
      else if (report.unknown || report.mentions) setState('warn', '⚠ Nom libre, à vérifier');
      else setState('ok', '✓ Nom libre');
      // All free: the badge and the list below already say it, no third « Nom libre ».
      const allFree = !report.conflicts && !report.unknown && !report.mentions;
      checkBox.replaceChildren(...[
        allFree ? null : h(
          'p',
          {
            class: report.conflicts
              ? 'alert alert-error'
              : report.unknown || report.mentions
                ? 'alert alert-warn'
                : 'alert alert-ok',
          },
          report.conflicts
            ? 'Ce nom est déjà pris.'
            : report.unknown
              ? 'Nom libre, mais une source n’a pas pu être vérifiée.'
              : report.mentions
                ? 'Nom libre, mais cité sur le forum : lisez ces messages avant de lancer (quelqu’un l’a peut-être pris).'
                : 'Nom libre partout.',
        ),
        renderChecks(report.checks),
      ].filter(Boolean));
    } catch (err) {
      if (seq === checkSeq) {
        setState('warn', '⚠ Vérification impossible');
        checkBox.replaceChildren(errorBox(err.message));
      }
    }
  }, 600);

  const repoInput = h('input', {
    type: 'text',
    value: form.repoName,
    required: true,
    spellcheck: 'false',
    autocomplete: 'off',
    oninput: (e) => {
      form.repoName = e.target.value.trim();
      form.repoEdited = true;
      renderPreview();
      runCheck();
    },
  });
  const nameInput = h('input', {
    type: 'text',
    value: form.displayName,
    required: true,
    maxlength: 30, // store rule (manifest.name)
    oninput: (e) => {
      form.displayName = e.target.value;
      if (!form.repoEdited) {
        form.repoName = defaultRepoName(form.displayName);
        repoInput.value = form.repoName;
      }
      renderPreview();
      runCheck();
    },
  });

  // Descriptions with counters.
  const descInputs = {};
  const counter = (lang) => {
    const el = h('span', { class: 'counter small' });
    const update = () => {
      const n = (form.description[lang] ?? '').trim().length;
      el.textContent = `${n} / 100`;
      el.classList.toggle('counter-bad', n < 10 || n > 100);
    };
    update();
    return { el, update };
  };
  const descFields = LANGS.map(({ key: lang, label }) => {
    const c = counter(lang);
    descInputs[lang] = h('input', {
      type: 'text',
      value: form.description[lang] ?? '',
      maxlength: 120,
      oninput: (e) => {
        form.description[lang] = e.target.value;
        c.update();
      },
    });
    descInputs[lang].counter = c;
    return field(h('span', {}, `Description (${label}) `, c.el), descInputs[lang], { error: errorEl(`description.${lang}`) });
  });
  const copyEnglish = h(
    'button',
    {
      class: 'button small',
      type: 'button',
      onclick: () => {
        for (const { key: lang } of LANGS) {
          if (!form.description[lang]?.trim()) {
            form.description[lang] = form.description.en ?? '';
            descInputs[lang].value = form.description[lang];
            descInputs[lang].counter.update();
          }
        }
      },
    },
    'Copier l’anglais dans les champs vides',
  );

  // Categories (1 to 3).
  const catBoxes = [];
  const catCount = h('span', { class: 'counter small' });
  const syncCats = () => {
    catCount.textContent = `${form.categories.size} / 3`;
    for (const box of catBoxes) box.disabled = !box.checked && form.categories.size >= 3;
  };
  const categories = h(
    'div',
    { class: 'grid-checks' },
    s.categories.map((c) => {
      const box = h('input', {
        type: 'checkbox',
        value: c.key,
        checked: form.categories.has(c.key),
        onchange: (e) => {
          if (e.target.checked) form.categories.add(c.key);
          else form.categories.delete(c.key);
          syncCats();
        },
      });
      catBoxes.push(box);
      return h('label', { class: 'check-line' }, box, ` ${c.label}`);
    }),
  );
  syncCats();

  // Automatic actions.
  const options = h(
    'div',
    { class: 'options' },
    s.options.map((o) => {
      const disabledReason =
        o.key === 'claude' && !s.claudeTokenSet ? `aucun jeton Claude (${authDisabled() ? 'Réglages' : 'Mon compte'})` : null;
      return h(
        'label',
        { class: 'check-line' },
        h('input', {
          type: 'checkbox',
          checked: form.actions[o.key],
          disabled: Boolean(disabledReason),
          onchange: (e) => {
            form.actions[o.key] = e.target.checked;
          },
        }),
        ` ${o.label}`,
        disabledReason ? h('span', { class: 'muted small' }, ` — ${disabledReason}`) : null,
      );
    }),
  );

  const simulateLocked = s.dryRun || !s.realLaunch;
  const simulate = h(
    'label',
    { class: 'check-line' },
    h('input', {
      type: 'checkbox',
      checked: form.simulate,
      disabled: simulateLocked,
      onchange: (e) => {
        form.simulate = e.target.checked;
      },
    }),
    ' Simulation : dérouler toutes les étapes sans rien créer',
    simulateLocked
      ? h(
          'span',
          { class: 'muted small' },
          s.dryRun ? ' — imposée (DRY_RUN=true)' : ' — imposée : lancement réel désactivé',
        )
      : null,
  );

  const formError = h('div');
  const submit = h('button', { class: 'button button-primary', type: 'submit' }, 'Lancer');

  const onSubmit = async (e) => {
    e.preventDefault();
    if (
      !form.simulate &&
      !(await ask(
        `Lancer pour de vrai ?\n\nLe dépôt public ${owner ?? '?'}/${form.repoName} va être créé sur GitHub, avec ses réglages, son issue de suivi` +
          `${form.actions.claude ? ' et Claude' : ''}.`,
        { ok: 'Lancer' },
      ))
    ) {
      return;
    }
    submit.disabled = true;
    submit.textContent = 'Lancement…';
    formError.replaceChildren();
    showErrors();
    try {
      const launch = await api('launches', {
        method: 'POST',
        body: {
          ideaKey: key || null,
          displayName: form.displayName,
          repoName: form.repoName,
          description: form.description,
          categories: [...form.categories],
          keywords: form.keywords,
          spec: form.spec,
          actions: form.actions,
          referenceRepo: form.referenceRepo,
          simulate: form.simulate,
          // Generic descriptions kept: Claude is asked to write real ones.
          autoFilled: ['fr', 'de', 'es'].some((l) => form.description[l] === prefill.description[l]),
        },
      });
      state.dashboard = null; // reservations may have changed
      location.hash = `#/suivi/${launch.id}`;
    } catch (err) {
      showErrors(err.details);
      formError.replaceChildren(errorBox(err.message));
      submit.disabled = false;
      submit.textContent = 'Lancer';
    }
  };

  const advanced = h(
    'details',
    { class: 'advanced' },
    h('summary', {}, 'Avancé : descriptions, catégories, mots-clés, cahier des charges, options'),
    h(
      'fieldset',
      {},
      h('legend', {}, 'Description du store (10 à 100 caractères)'),
      descFields,
      copyEnglish,
    ),
    h(
      'fieldset',
      {},
      h('legend', {}, h('span', {}, 'Catégories (1 à 3) '), catCount),
      categories,
      errorEl('categories'),
    ),
    h(
      'fieldset',
      {},
      h('legend', {}, 'Mots-clés et cahier des charges'),
      field(
        'Mots-clés (séparés par des virgules)',
        h('input', {
          type: 'text',
          value: form.keywords,
          oninput: (e) => {
            form.keywords = e.target.value;
          },
        }),
        {
          hint: `Facultatif. Avec des mots-clés, le manifeste demande Gladys ${s.keywordsMinGladys} minimum (règle du store).`,
          error: errorEl('keywords'),
        },
      ),
      field(
        'Cahier des charges',
        h('textarea', {
          rows: 8,
          oninput: (e) => {
            form.spec = e.target.value;
          },
        }, form.spec),
        { hint: 'Ajouté à CLAUDE.md (section « Objectif ») et à l’issue de suivi.', error: errorEl('spec') },
      ),
    ),
    h('fieldset', {}, h('legend', {}, 'Actions automatiques'),
      field(
        'Dépôt de référence (CI et options du dépôt)',
        h('input', {
          type: 'text',
          value: form.referenceRepo,
          placeholder: 'ex. mon-compte/gladys-mon-integration',
          autocomplete: 'off',
          spellcheck: 'false',
          oninput: (e) => {
            form.referenceRepo = e.target.value.trim();
          },
        }),
        {
          hint: 'Vide = CI du modèle et config/repo-settings.json. Sinon, les workflows, Dependabot, les options de fusion, la sécurité, les permissions des Actions et les étiquettes sont copiés depuis ce dépôt. Valeur par défaut : page Réglages.',
          error: errorEl('referenceRepo'),
        },
      ),
      options, simulate),
  );

  setView(
    pageHead({
      back: { href: '#/', label: 'Tableau de bord' },
      title: `Lancer ${prefill.displayName || 'une intégration'}`,
      intro: prefill.idea?.description || null,
    }),
    h(
      'form',
      { class: 'launch-form', onsubmit: onSubmit, novalidate: true },
      h(
        'fieldset',
        {},
        h('legend', {}, 'Nom'),
        field('Nom affiché dans Gladys', nameInput, { error: errorEl('displayName') }),
        field('Nom du dépôt GitHub', repoInput, {
          hint: 'Commence obligatoirement par gladys- (l’appli ne travaille que sur ces dépôts).',
          error: errorEl('repoName'),
        }),
        preview,
        checkBox,
      ),
      h(
        'p',
        { class: 'muted small' },
        'Le reste est rempli depuis le tracker. Claude rédige ensuite les vraies descriptions fr, de et es.',
      ),
      // The options come before the button: they are seen before launching.
      advanced,
      formError,
      h('div', { class: 'form-actions launch-actions' }, submit),
    ),
  );
  renderPreview();
  runCheck();
}

// --- follow screen ---------------------------------------------------------------------

const follow = { integ: null, tab: 'lancement', open: new Set(), openLists: new Set(), live: {} };

function linkOrText(href, label, simulated) {
  return simulated ? h('span', { class: 'link-off', title: 'Simulation : n’existe pas' }, label) : extLink(href, label);
}

/** Launch progress: finished steps / all steps. */
function stepProgress(steps) {
  const finished = steps.filter((s) => ['done', 'skipped', 'warning'].includes(s.status)).length;
  return h(
    'div',
    { class: 'step-progress' },
    h('progress', { max: steps.length || 1, value: finished, 'aria-label': 'Avancement du lancement' }),
    h('span', { class: 'muted small' }, `${finished} / ${steps.length} étapes`),
  );
}

/** Text with its https links made clickable (safe: text nodes + extLink). */
function linkify(text) {
  const parts = String(text ?? '').split(/(https:\/\/[^\s)]+[^\s).,;:])/g);
  return parts.map((part, i) => (i % 2 ? extLink(part, part.replace(/^https:\/\/(www\.)?/, '')) : part));
}

function renderStep(step, integ, { retryPath = `launches/${integ.id}/steps/${step.id}/retry`, busy = integ.status === 'running' } = {}) {
  const lines = step.status === 'running' ? (follow.live[step.id] ?? []) : step.log ?? [];
  const detailsOpen = follow.open.has(step.id) || step.status === 'running';
  const preview = step.data?.preview;
  const checks = step.data?.checks;

  const details = h(
    'details',
    { open: detailsOpen },
    h(
      'summary',
      {
        // Only a click by the user keeps a journal open across refreshes.
        onclick: (e) => {
          if (e.currentTarget.parentElement.open) follow.open.delete(step.id);
          else follow.open.add(step.id);
        },
      },
      `Journal (${lines.length})`,
    ),
    checks ? renderChecks(checks) : null,
    h(
      'pre',
      { class: 'log', dataset: { log: step.id } },
      lines.map((l) => h('span', { class: `log-${l.level}` }, `${new Date(l.t).toLocaleTimeString('fr-FR')}  ${l.message}\n`)),
    ),
    preview
      ? h(
          'div',
          { class: 'files' },
          h('p', { class: 'small muted' }, 'Fichiers qui seraient écrits :'),
          Object.entries(preview).map(([path, content]) =>
            h('details', { class: 'file' }, h('summary', {}, path), h('pre', { class: 'log' }, content)),
          ),
        )
      : null,
  );

  return h(
    'li',
    { class: `step step-${step.status}` },
    h(
      'div',
      { class: 'step-head' },
      statusBadge(step.status),
      h('strong', {}, step.title),
      step.essential ? h('span', { class: 'badge', title: 'Une erreur ici arrête le lancement' }, 'essentielle') : null,
      h('span', { class: 'spacer' }),
      // « Relancer » only where something went wrong (an error, or a step to check again).
      ['error', 'warning'].includes(step.status)
        ? h(
            'button',
            {
              class: `button small${step.status === 'error' ? ' button-primary' : ''}`,
              type: 'button',
              disabled: busy,
              onclick: async (e) => {
                const button = e.currentTarget;
                button.disabled = true;
                try {
                  await api(retryPath, { method: 'POST' });
                } catch (err) {
                  notifyError(err.message);
                  button.disabled = false;
                }
              },
            },
            'Relancer',
          )
        : null,
    ),
    step.message ? h('p', { class: 'step-msg' }, linkify(step.message)) : null,
    step.status !== 'todo' && (lines.length || preview || checks) ? details : null,
  );
}

/**
 * Steps of a launch or a publication: the finished ones folded in one line
 * (« ✓ 15 étapes faites »), the others (error, warning, running, to do) shown.
 */
function stepList(steps, integ, { publish = false, busy } = {}, key = 'launch') {
  const options = (step) =>
    publish ? { retryPath: `launches/${integ.id}/publish/${step.id}/retry`, busy } : {};
  const running = steps.some((st) => st.status === 'running');
  const finished = steps.filter((st) => ['done', 'skipped'].includes(st.status));
  const fold = !running && finished.length >= 3;
  const shown = fold ? steps.filter((st) => !finished.includes(st)) : steps;
  const folded = fold
    ? h(
        'details',
        {
          class: 'steps-folded',
          open: follow.openLists.has(key),
          ontoggle: (e) => (e.currentTarget.open ? follow.openLists.add(key) : follow.openLists.delete(key)),
        },
        h('summary', {}, h('span', { class: 'steps-folded-mark', 'aria-hidden': 'true' }, '✓'),
          `${finished.length} étape${finished.length > 1 ? 's' : ''} faite${finished.length > 1 ? 's' : ''}`,
          h('span', { class: 'muted small' }, ' · voir le détail')),
        h('ol', { class: 'steps' }, finished.map((step) => renderStep(step, integ, options(step)))),
      )
    : null;
  return [folded, shown.length ? h('ol', { class: 'steps' }, shown.map((step) => renderStep(step, integ, options(step)))) : null];
}

/** "Publier": one click, then every publication step follows. */
function renderPublish(integ) {
  if (integ.simulate) {
    return h('p', { class: 'muted small' }, 'Simulation : la publication n’est possible que pour un vrai lancement.');
  }
  const publish = integ.publish ?? { status: null, stepList: [] };
  const running = publish.status === 'running';
  const launchOk = ['done', 'warning'].includes(integ.status);
  const failed = publish.status === 'error';
  const button = h(
    'button',
    {
      class: 'button button-primary',
      type: 'button',
      disabled: running || !launchOk,
      title: !launchOk
        ? 'Le lancement doit être terminé'
        : failed
          ? 'Refait toute la publication depuis le début, sur le code actuel de la branche principale'
          : null,
      onclick: async (e) => {
        const again = integ.release ? ` (nouvelle version après la v${integ.release.version})` : '';
        const restart = failed ? 'La publication repart du début (étapes déjà faites refaites, sans danger).\n\n' : '';
        if (
          !(await ask(
            restart +
              `Publier « ${integ.displayName} » dans le store Gladys${again} ?\n\n` +
              'L’appli lance le contrôle du store, la release, vérifie l’image, ajoute le topic officiel, puis suit l’indexeur.',
            { ok: 'Publier' },
          ))
        ) {
          return;
        }
        button.disabled = true;
        try {
          follow.integ = await api(`launches/${integ.id}/publish`, { method: 'POST' });
          renderFollow();
        } catch (err) {
          notifyError(err.message);
          button.disabled = false;
        }
      },
    },
    failed ? 'Recommencer la publication' : integ.release ? 'Publier une nouvelle version' : 'Publier',
  );
  return h(
    'section',
    { class: 'publish' },
    h(
      'div',
      { class: 'follow-head' },
      h('h2', {}, 'Publication'),
      publish.status ? statusBadge(publish.status, OVERALL_LABELS) : null,
      h('span', { class: 'spacer' }),
      button,
    ),
    publish.status === 'error'
      ? h('p', { class: 'muted small' }, 'Corrigez le problème indiqué (sur la branche principale si c’est un fichier du dépôt), puis cliquez sur « Relancer » sur l’étape en erreur : la publication reprend là où elle s’est arrêtée, sans refaire de version. Ou « Recommencer la publication » pour tout refaire.')
      : null,
    publish.stepList.length
      ? stepList(publish.stepList, integ, { busy: running, publish: true }, 'publish')
      : h(
          'p',
          { class: 'muted small' },
          'Quand le développement est fusionné sur la branche principale : un clic lance le contrôle du store, la release, la vérification de l’image, le topic officiel et le suivi de l’indexeur.',
        ),
  );
}

/** « Lancement » tab: once the launch is over, the publication comes first (that is what is left to do). */
function launchTab(integ) {
  const launch = [stepProgress(integ.stepList), stepList(integ.stepList, integ)];
  const over = ['done', 'warning'].includes(integ.status) && !integ.simulate;
  if (!over) return [...launch, renderPublish(integ)];
  return [
    renderPublish(integ),
    h('section', { class: 'launch-section' }, h('div', { class: 'follow-head' }, h('h2', {}, 'Lancement'), statusBadge(integ.status, OVERALL_LABELS)), launch),
  ];
}

function renderFollow() {
  const integ = follow.integ;
  if (!integ) return;
  const sim = Boolean(integ.simulate);
  const links = integ.links ?? {};
  const linkItems = [
    links.repo && linkOrText(links.repo, 'Dépôt', sim),
    links.issue && linkOrText(links.issue, 'Issue de suivi', sim),
    links.actions && linkOrText(links.actions, 'Actions', sim),
    // github.dev: GitHub's editor in the browser, always available (Codespaces needs a quota).
    links.repo && linkOrText(links.repo.replace(/^https:\/\/github\.com\//, 'https://github.dev/'), 'Ouvrir dans github.dev', sim),
    links.codespaces && linkOrText(links.codespaces, 'Ouvrir dans Codespaces', sim),
    links.forum && linkOrText(links.forum, 'Annonce sur le forum', sim),
    links.release && extLink(links.release, `Release v${integ.release?.version ?? ''}`),
  ].filter(Boolean);

  const tabs = h(
    'nav',
    { class: 'tabs', 'aria-label': 'Onglets' },
    h('a', { href: `#/suivi/${integ.id}`, 'aria-current': follow.tab === 'lancement' ? 'page' : null }, 'Lancement'),
    h('a', { href: `#/suivi/${integ.id}/dev`, 'aria-current': follow.tab === 'dev' ? 'page' : null }, 'Développement'),
  );

  if (follow.tab === 'dev') openDevStream(integ.id);
  else closeDevStream();

  const body =
    follow.tab === 'dev'
      ? renderDev()
      : launchTab(integ);

  setView(
    pageHead({
      back: { href: '#/mes-integrations', label: 'Mes intégrations' },
      title: integ.displayName,
      badges: [
        phaseBadge(integ),
        sim ? h('span', { class: 'badge badge-warn' }, 'Simulation') : null,
      ],
      meta: [h('code', {}, `${integ.owner}/${integ.repoName}`), ` · lancé le ${formatDate(integ.createdAt)}`],
    }),
    linkItems.length ? h('p', { class: 'links' }, linkItems) : null,
    sim && linkItems.length ? h('p', { class: 'muted small' }, 'Simulation : ces liens ne mènent nulle part.') : null,
    tabs,
    body,
  );
}

// --- "Développement" tab ---------------------------------------------------------------

const QUICK_MESSAGES = [
  'Explique ce que tu fais',
  'Ajoute des tests',
  'Fais plus simple',
  'Arrête-toi là et ouvre la PR',
];

const RUN_LABELS = {
  queued: 'En attente',
  in_progress: 'En cours',
  completed: 'Terminée',
  requested: 'Demandée',
  waiting: 'En attente',
  none: 'Pas encore lancée',
};

const CONCLUSIONS = {
  failure: 'Échec',
  cancelled: 'Annulée',
  timed_out: 'Délai dépassé',
  action_required: 'Action requise',
  startup_failure: 'Échec au démarrage',
  skipped: 'Sautée',
  neutral: 'Neutre',
};

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

function fmtTime(iso) {
  return iso ? new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
}

function runBadge(run) {
  if (!run) return h('span', { class: 'badge' }, 'Aucune');
  if (run.status !== 'completed') return h('span', { class: 'badge st st-running' }, RUN_LABELS[run.status] ?? run.status);
  const ok = run.conclusion === 'success';
  return h('span', { class: `badge st ${ok ? 'st-done' : 'st-error'}` }, ok ? 'Réussie' : (CONCLUSIONS[run.conclusion] ?? run.conclusion));
}

function card(title, ...children) {
  return h('section', { class: 'dev-card' }, h('h2', {}, title), ...children);
}

async function devAction(path, body, button) {
  if (button) button.disabled = true;
  try {
    const res = await api(`launches/${follow.integ.id}/dev/${path}`, { method: 'POST', body });
    if (res.simulated) notify('Mode simulation (DRY_RUN) : rien n’a été envoyé.', { tone: 'warn' });
    return res;
  } catch (err) {
    notifyError(err.message);
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

/** Message box: created once, so a draft survives the live refreshes. */
function composeCard() {
  if (follow.compose) return follow.compose;
  const text = h('textarea', { rows: 3, placeholder: 'Votre message à Claude (posté dans l’issue avec @claude)' });
  const send = h(
    'button',
    {
      class: 'button button-primary',
      type: 'button',
      onclick: async (e) => {
        if (!text.value.trim()) return;
        const res = await devAction('message', { text: text.value }, e.currentTarget);
        if (res && !res.simulated) {
          text.value = '';
          sent.textContent = 'Message posté. Claude démarre dans quelques secondes.';
        }
      },
    },
    'Envoyer',
  );
  const sent = h('p', { class: 'small muted' });
  follow.compose = card(
    'Écrire à Claude',
    h(
      'div',
      { class: 'quick' },
      QUICK_MESSAGES.map((m) =>
        h(
          'button',
          {
            class: 'button small',
            type: 'button',
            onclick: () => {
              text.value = m;
              text.focus();
            },
          },
          m,
        ),
      ),
    ),
    text,
    h('div', { class: 'form-actions' }, send),
    sent,
  );
  return follow.compose;
}

// What the automatic end of development did last, and why it waits (Réglages → « Fin du développement »).
const AUTOPILOT_TEXT = {
  'claude-working': 'Claude travaille : la pull request sera ouverte, puis fusionnée, quand il aura fini.',
  'claude-resumed': 'Claude s’était arrêté avant la fin : il a été relancé.',
  'claude-resume-sent': 'Claude a été relancé : en attente de sa nouvelle exécution.',
  'claude-stopped': 'Claude s’est arrêté plusieurs fois avant la fin : à vous de voir (« Relancer Claude », ou plus de tours dans Réglages). Rien n’est fusionné.',
  'claude-limit': 'Limite de l’abonnement Claude : relance automatique après la remise à zéro.',
  'pr-opened': 'Pull request de Claude ouverte, la CI va tourner.',
  'ci-requested': 'CI lancée sur la pull request de Claude.',
  'ci-running': 'CI en cours : la pull request sera fusionnée dès qu’elle sera verte.',
  'fix-asked': 'CI en échec : correction demandée à Claude.',
  'ci-failed': 'CI en échec, corrections déjà demandées à Claude : à vous de voir. Rien n’est fusionné.',
  merged: 'CI verte : pull request fusionnée, publication lancée.',
  publish: 'Pull request fusionnée : publication lancée.',
  'already-published': 'Publication déjà lancée pour cette pull request.',
  'wait-merge': 'En attente de votre fusion de la pull request (mode « publication dès la fusion »).',
  nothing: 'Rien à faire pour l’instant : pas encore de branche ni de pull request de Claude.',
  off: 'Fin du développement manuelle (Réglages).',
};

const REQUEST_NAMES = {
  scene_triggers: 'déclencheurs',
  scene_actions: 'actions de scène',
  widgets: 'widgets',
  translations: 'langues DE/ES',
};

/** « Demander à Claude » sent from « Mes intégrations »: where it stands (Développement tab). */
function featuresRequestLine(integ) {
  const request = integ?.featuresRequest;
  const queued = integ?.featuresQueued;
  if (!request && !queued) return '';
  if (queued) {
    return h('p', { class: 'alert alert-info small' }, h('strong', {}, 'Demande à Claude : '),
      `en file d’attente depuis ${formatDate(queued.at)} (une à la fois par abonnement Claude).`);
  }
  const published = integ.release?.at && integ.release.at > request.at;
  const what = (request.missing ?? []).map((k) => REQUEST_NAMES[k] ?? k).join(', ');
  const last = integ.featuresFinish?.last;
  const state = published
    ? `nouvelle version v${integ.release.version} publiée.`
    : last
      ? `${last.text ?? last.outcome}${integ.featuresFinish.follow ? ' Suivi automatique toutes les 10 minutes.' : ''} (vérifié à ${fmtTime(last.at)})`
      : integ.release
        ? 'en attente de Claude. « Terminer » dans « Mes intégrations » ouvre sa pull request, fusionne et publie.'
        : 'en attente de Claude.';
  return h('p', { class: `alert ${last?.outcome === 'error' || last?.outcome === 'claude-stopped' ? 'alert-warn' : 'alert-info'} small` },
    h('strong', {}, `Demande à Claude du ${formatDate(request.at)}${what ? ` (${what})` : ''} : `),
    state,
    request.url ? h('span', {}, ' ', extLink(request.url, 'voir le message')) : null);
}

function autopilotLine(last) {
  if (!last) return '';
  const text = last.outcome === 'error' ? `Erreur : ${last.message}` : AUTOPILOT_TEXT[last.outcome] ?? last.outcome;
  return h('p', { class: `alert ${last.outcome === 'error' ? 'alert-error' : 'alert-info'} small` },
    h('strong', {}, 'Fin automatique : '), text, h('span', { class: 'muted' }, ` (vérifié à ${fmtTime(last.at)}, toutes les 5 minutes)`));
}

function renderDev() {
  follow.devEl ??= h('div', { class: 'dev' });
  const el = follow.devEl;
  const snap = follow.dev;
  if (!snap) {
    el.replaceChildren(follow.devError ? errorBox(follow.devError) : loading('Lecture de GitHub…'));
    return el;
  }
  if (snap.simulated) {
    el.replaceChildren(
      emptyState('flask', 'Rien à suivre en simulation', 'Aucun dépôt n’a été créé : il n’y a pas de développement réel. Faites un vrai lancement pour suivre Claude ici.'),
    );
    return el;
  }

  const alerts = snap.alerts.map((a) =>
    h(
      'div',
      { class: `alert ${a.kind === 'limit' || a.kind === 'max-turns' ? 'alert-warn' : 'alert-error'} dev-alert` },
      h('strong', {}, a.kind === 'limit' ? 'Limite d’abonnement' : a.kind === 'tests' ? 'Tests en échec' : a.kind === 'max-turns' ? 'Limite de tours atteinte' : 'Claude s’est arrêté'),
      ' ',
      a.message,
      ' ',
      a.url ? extLink(a.url, 'Voir l’exécution') : null,
      snap.claudeEnabled && snap.issue
        ? h(
            'div',
            {},
            h(
              'button',
              {
                class: 'button button-primary small',
                type: 'button',
                title: a.kind === 'limit' ? 'À utiliser une fois la limite levée' : null,
                onclick: (e) => devAction('retry', {}, e.currentTarget),
              },
              'Relancer Claude',
            ),
          )
        : null,
    ),
  );

  const plan = snap.plan
    ? card(
        'Plan de Claude',
        h(
          'p',
          {},
          h('span', { class: `badge st ${snap.plan.state === 'finished' ? 'st-done' : snap.plan.state === 'error' ? 'st-error' : 'st-running'}` },
            snap.plan.state === 'finished' ? 'Terminé' : snap.plan.state === 'error' ? 'Erreur' : 'En cours'),
          snap.plan.total ? ` ${snap.plan.done} / ${snap.plan.total} fait` : '',
          ' · ',
          extLink(snap.plan.url, 'voir le commentaire'),
        ),
        snap.plan.total
          ? h('progress', { max: snap.plan.total, value: snap.plan.done, 'aria-label': 'Avancement du plan' })
          : null,
        h(
          'ul',
          { class: 'todo' },
          snap.plan.items.map((i) =>
            h('li', { class: i.done ? 'done' : '' }, h('input', { type: 'checkbox', checked: i.done, disabled: true }), ` ${i.text}`),
          ),
        ),
      )
    : card(
        'Plan de Claude',
        h(
          'p',
          { class: 'muted' },
          snap.claudeEnabled
            ? 'Pas encore de plan : Claude publie son commentaire de suivi dans l’issue au démarrage.'
            : 'Claude n’est pas activé pour cette intégration (pas de jeton Claude au lancement).',
        ),
      );

  const run = snap.claudeRun;
  const runCard = card(
    'Exécution de Claude',
    run
      ? [
          h('p', {}, runBadge(run), ` ${fmtDuration(run.durationMs)} · `, extLink(run.url, 'voir sur GitHub')),
          h(
            'ul',
            { class: 'checks' },
            run.steps.map((st) =>
              h(
                'li',
                { class: `check check-${st.conclusion === 'success' || st.conclusion === 'skipped' ? 'ok' : st.conclusion === 'failure' ? 'ko' : 'unknown'}` },
                h('span', { class: 'check-icon', 'aria-hidden': 'true' }, st.status !== 'completed' ? '…' : st.conclusion === 'failure' ? '✗' : '✓'),
                st.name,
              ),
            ),
          ),
        ]
      : h('p', { class: 'muted' }, 'Aucune exécution de claude.yml pour l’instant.'),
  );

  const pr = snap.pr;
  const ci = snap.ci;
  const ciLine = ci
    ? h(
        'p',
        {},
        'CI : ',
        ci.status === 'none'
          ? h('span', { class: 'badge' }, 'pas encore lancée')
          : ci.status === 'requested'
            ? h('span', { class: 'badge st st-running' }, 'demandée')
            : runBadge(ci),
        ci.url ? [' ', extLink(ci.url, 'détail')] : null,
      )
    : null;
  const prCard = card(
    'Pull request',
    pr
      ? [
          h('p', {}, h('strong', {}, `#${pr.number} `), pr.title, ' ', h('span', { class: `badge st ${pr.state === 'merged' ? 'st-done' : pr.state === 'open' ? 'st-running' : ''}` }, pr.state === 'merged' ? 'fusionnée' : pr.state === 'open' ? (pr.draft ? 'brouillon' : 'ouverte') : 'fermée')),
          ciLine,
          h('p', { class: 'links' }, extLink(pr.url, 'Ouvrir la PR'), extLink(pr.diffUrl, 'Voir le diff')),
        ]
      : [
          h('p', { class: 'muted' }, snap.branch ? 'Pas encore de pull request pour cette branche.' : 'Pas encore de branche de travail.'),
          ciLine,
          snap.branch
            ? h('button', { class: 'button small', type: 'button', onclick: (e) => devAction('pr', {}, e.currentTarget) }, 'Ouvrir la PR')
            : null,
        ],
  );

  const commitsCard = card(
    'Commits et fichiers',
    snap.branch ? h('p', { class: 'small' }, 'Branche ', h('code', {}, snap.branch)) : null,
    snap.commits.length
      ? h(
          'ul',
          { class: 'commits' },
          snap.commits.map((c) =>
            h('li', {}, extLink(c.url, h('code', {}, c.short)), ` ${c.message} `, h('span', { class: 'muted small' }, c.date ? formatDate(c.date) : '')),
          ),
        )
      : h('p', { class: 'muted' }, 'Aucun commit sur une branche de travail.'),
    snap.files.length
      ? [
          h('p', { class: 'small' }, `${snap.files.length} fichier${snap.files.length > 1 ? 's' : ''} · `, h('span', { class: 'plus' }, `+${snap.totals.additions}`), ' ', h('span', { class: 'minus' }, `−${snap.totals.deletions}`)),
          h(
            'ul',
            { class: 'files-list' },
            snap.files.map((f) =>
              h('li', {}, h('code', {}, f.filename), ' ', h('span', { class: 'plus' }, `+${f.additions}`), ' ', h('span', { class: 'minus' }, `−${f.deletions}`)),
            ),
          ),
        ]
      : null,
  );

  const activityCard = card(
    'Fil d’activité',
    snap.activity.length
      ? h(
          'ul',
          { class: 'activity' },
          snap.activity.map((a) =>
            h(
              'li',
              { class: `act act-${a.kind}` },
              h('span', { class: 'muted small' }, formatDate(a.t)),
              ' ',
              a.url ? extLink(a.url, a.text) : a.text,
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'Rien pour l’instant.'),
  );

  el.replaceChildren(
    ...alerts,
    autopilotLine(follow.integ?.autopilot?.last),
    featuresRequestLine(follow.integ),
    ...(follow.devError ? [h('p', { class: 'alert alert-warn' }, `GitHub n’a pas répondu : ${follow.devError}`)] : []),
    h(
      'div',
      { class: 'dev-grid' },
      h('div', { class: 'dev-col' }, plan, runCard, snap.claudeEnabled && snap.issue ? composeCard() : null),
      h('div', { class: 'dev-col' }, prCard, commitsCard, activityCard),
    ),
    h('p', { class: 'muted small', id: 'dev-stamp' }, `Mis à jour à ${fmtTime(snap.updatedAt)} · GitHub est relu toutes les 20 s, seulement quand cette page est ouverte et visible.`),
  );
  return el;
}

function openDevStream(id) {
  devWanted = id;
  // Hidden page (another tab, minimized window): GitHub is not read for nobody.
  if (devStream || document.hidden) return;
  devStream = new EventSource(`api/launches/${encodeURIComponent(id)}/dev/events`);
  devStream.addEventListener('dev', (e) => {
    follow.dev = JSON.parse(e.data);
    follow.devError = null;
    if (follow.tab === 'dev') renderDev();
  });
  devStream.addEventListener('dev-ping', (e) => {
    const { updatedAt } = JSON.parse(e.data);
    if (follow.dev) follow.dev.updatedAt = updatedAt;
    const stamp = document.getElementById('dev-stamp');
    if (stamp) stamp.firstChild.textContent = `Mis à jour à ${fmtTime(updatedAt)} · GitHub est relu toutes les 20 s, seulement quand cette page est ouverte et visible.`;
  });
  devStream.addEventListener('dev-error', (e) => {
    follow.devError = JSON.parse(e.data).message;
    if (follow.tab === 'dev') renderDev();
  });
}

// The server reads GitHub every 20 s only while a stream is open: cut while the
// page is hidden, opened again (with a fresh read) when it is shown.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) closeDevStream({ keep: true });
  else if (devWanted && follow.tab === 'dev' && follow.integ?.id === devWanted) openDevStream(devWanted);
});

async function showFollow(id, tab) {
  closeStream();
  if (follow.integ?.id !== id) {
    follow.open = new Set();
    follow.live = {};
    follow.integ = null;
    follow.dev = null;
    follow.devError = null;
    follow.devEl = null;
    follow.compose = null;
    setView(loading());
  }
  follow.tab = tab === 'dev' ? 'dev' : 'lancement';
  try {
    follow.integ = await api(`launches/${encodeURIComponent(id)}`);
  } catch (err) {
    setView(errorBox(err.message), h('a', { class: 'button', href: '#/mes-integrations' }, 'Mes intégrations'));
    return;
  }
  renderFollow();

  if (stream) return;
  stream = new EventSource(`api/launches/${encodeURIComponent(id)}/events`);
  stream.addEventListener('launch', (e) => {
    follow.integ = JSON.parse(e.data);
    for (const step of follow.integ.stepList) if (step.status !== 'running') delete follow.live[step.id];
    renderFollow();
  });
  stream.addEventListener('log', (e) => {
    const entry = JSON.parse(e.data);
    (follow.live[entry.step] ??= []).push(entry);
    const pre = document.querySelector(`pre[data-log="${CSS.escape(entry.step)}"]`);
    if (pre) {
      pre.append(
        h('span', { class: `log-${entry.level}` }, `${new Date(entry.t).toLocaleTimeString('fr-FR')}  ${entry.message}\n`),
      );
    } else {
      renderFollow();
    }
  });
}

// --- my integrations ---------------------------------------------------------------------

/** A batch: its launches one after the other, then the forum message. */
async function showBatch(id) {
  closeStream();
  const head = pageHead({ back: { href: '#/mes-integrations', label: 'Mes intégrations' }, title: 'Lot de lancements' });
  setView(head, loading());
  const labels = { waiting: 'En attente', gone: 'Oubliée', ...OVERALL_LABELS };
  const render = (batch) => {
    const finished = batch.launches.filter((l) => !['waiting', 'running'].includes(l.status)).length;
    const forum = batch.forum;
    setView(
      pageHead({
        back: { href: '#/mes-integrations', label: 'Mes intégrations' },
        title: `Lot de ${batch.launches.length} lancements${batch.simulate ? ' (simulation)' : ''}`,
        intro: `Lancé le ${formatDate(batch.createdAt)}${batch.launchedBy && !batch.launchedBy.virtual ? ` par ${batch.launchedBy.username}` : ''}. Les lancements se font l’un après l’autre.`,
      }),
      h('div', { class: 'step-progress' },
        h('progress', { max: batch.launches.length, value: finished, 'aria-label': 'Avancement du lot' }),
        h('span', { class: 'muted small' }, `${finished} / ${batch.launches.length} lancements terminés`)),
      h('ul', { class: 'mine' }, batch.launches.map((l) =>
        h('li', { class: 'mine-item' },
          h('span', { class: 'mine-avatar', 'aria-hidden': 'true' }, (l.displayName || '?').trim().charAt(0).toUpperCase()),
          h('div', { class: 'mine-main' },
            l.status === 'gone' ? h('span', { class: 'mine-name' }, l.displayName) : h('a', { href: `#/suivi/${l.id}`, class: 'mine-name' }, l.displayName),
            h('span', { class: 'muted small' }, l.message ?? l.repo ?? '')),
          ['waiting', 'gone'].includes(l.status) ? statusBadge(l.status, labels) : phaseBadge(l)))),
      forum?.status === 'posted'
        ? h('div', { class: 'alert alert-ok' }, `Message « Je prends : » posté sur le forum avant les lancements, pour ${forum.count} intégration${forum.count > 1 ? 's' : ''} : `, extLink(forum.url, `message n° ${forum.postNumber}`))
        : forum
          ? h('div', { class: `alert ${forum.status === 'error' ? 'alert-error' : 'alert-warn'}` }, forum.message, ' ', h('a', { href: '#/mes-integrations' }, 'Mes intégrations'))
          : null,
      batch.status !== 'done'
        ? h('div', { class: 'alert alert-info' }, 'Lancements en cours…')
        : h('div', { class: 'alert alert-ok' }, batch.simulate
            ? 'Simulation terminée : rien n’a été créé ni posté.'
            : 'Lancements terminés : Claude développe maintenant chaque intégration (voir le badge de chacune), puis vient la publication.'),
      batch.status === 'done' && !batch.simulate
        ? h('div', { class: 'alert alert-info' },
            'Pensez à activer les alertes de sécurité (Watch → Custom → Security alerts) sur les nouveaux dépôts : la liste est dans ',
            h('a', { href: '#/mes-integrations' }, 'Mes intégrations'), '.')
        : null,
    );
    return batch.status === 'done';
  };
  const tick = async () => {
    if (!location.hash.startsWith(`#/lot/${id}`)) return;
    try {
      if (!render(await api(`batches/${encodeURIComponent(id)}`))) setTimeout(tick, 2000);
    } catch (err) {
      setView(head, errorBox(err.message));
    }
  };
  tick();
}

// « Issues et PR »: open issues and pull requests of the integrations (GitHub search, kept 5 minutes on the server).
// scope 'own' by default: my repositories, those in collaboration one choice away.
const threads = { data: null, kind: 'all', search: '', bots: false, scope: 'own' };

/** Waiting for an answer: a person's issue or pull request without any comment yet. */
const threadUnanswered = (t) => !t.bot && t.comments === 0;

async function loadThreads({ refresh = false } = {}) {
  threads.data = await api(`threads${refresh ? '?refresh=1' : ''}`);
  renderThreadsBadge();
  return threads.data;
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

async function showThreads() {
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
          showThreads();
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
      setView(head(), errorBox(err.message));
      return;
    }
    if (!location.hash.startsWith('#/issues')) return;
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

// « Mes intégrations »: filters kept while moving between pages.
// scope 'own': my repositories by default, the ones in collaboration one choice away.
const mine = { search: '', phase: '', scope: 'own', list: [], features: {}, featuresError: null, todo: {} };

const PHASES = {
  running: 'Lancement ou publication en cours',
  dev: 'En développement',
  published: 'Publiées',
  error: 'En erreur',
  simulation: 'Simulations',
};

/** Phase of an integration, for the filters and the counters (same logic as phaseBadge). */
function phaseOf(integ) {
  if (integ.simulate) return 'simulation';
  const launch = integ.status;
  const publish = integ.publish?.status;
  if (launch === 'running' || publish === 'running') return 'running';
  if (launch === 'error' || publish === 'error') return 'error';
  if (!['done', 'warning'].includes(launch)) return 'running';
  return integ.release ? 'published' : 'dev';
}

const FEATURE_LABELS = {
  scene_triggers: ['Déclencheurs', 'déclencheurs de scène'],
  scene_actions: ['Actions', 'actions de scène'],
  widgets: ['Widgets', 'widgets'],
  translations: ['Langues DE/ES', 'traductions allemand et espagnol'],
};

/** An integration Claude can complete: real repository, Claude on, something missing. */
function canAskFeatures(integ) {
  const f = mine.features[integ.id];
  return Boolean(!integ.simulate && integ.claude && integ.issueNumber && f && !f.error && f.missing?.length && !f.queued);
}

/** Published, Claude asked, new version not out yet: « Terminer » (pull request, merge, publication). */
function canFinish(integ) {
  const f = mine.features[integ.id];
  return Boolean(!integ.simulate && integ.release && f && !f.error && f.request?.pending);
}

/** One « Terminer » step; returns the text of what was done (throws on error). */
async function finishOne(integ) {
  const done = await api(`launches/${integ.id}/features/finish`, { method: 'POST' });
  if (done.simulated) return 'mode simulation, rien n’a été fait';
  mine.features[integ.id] = { ...mine.features[integ.id], finish: done, follow: done.follow };
  return `${done.text}${done.follow ? ' Suivi automatique jusqu’à la publication (toutes les 10 minutes).' : ''}`;
}

/** « Terminer » for a whole batch (one forum message once they are all out): one line per integration. */
async function finishMany(item) {
  if (!item.batch) return finishOne(item);
  const done = await api('features/finish', { method: 'POST', body: { ids: item.batch.map((i) => i.id) } });
  if (done.simulated) return 'mode simulation, rien n’a été fait';
  for (const r of done.results) mine.features[r.id] = { ...mine.features[r.id], finish: r, follow: r.follow };
  return `\n${done.results.map((r) => `   ${r.outcome === 'error' ? '✗' : '•'} ${r.displayName} : ${r.text}`).join('\n')}\nSuivi automatique jusqu’à la publication ; un seul message sur le forum pour le lot.`;
}

/** Runs `fn` on each integration, one by one; the button shows the progress. */
async function runBatch(button, list, fn) {
  button.disabled = true;
  const lines = [];
  for (const [n, integ] of list.entries()) {
    button.textContent = `En cours… ${n + 1}/${list.length}`;
    try {
      lines.push(`✓ ${integ.displayName} : ${await fn(integ)}`);
    } catch (err) {
      lines.push(`✗ ${integ.displayName} : ${err.message}`);
    }
  }
  await loadMineFeatures({ force: true });
  notify(lines.join('\n'), { tone: lines.some((l) => l.startsWith('✗')) ? 'warn' : 'ok' });
}

/** The repository belongs to the target account (else: I am a collaborator). */
function isOwnRepo(integ) {
  return !mine.owner || String(integ.owner ?? '').toLowerCase() === mine.owner.toLowerCase();
}

const TYPE_LABELS = { device: 'Appareil', calendar: 'Calendrier', ai: 'IA' };

/** 29/11/2026: the date alone, for the table (the time is in the tooltip of « Suivi »). */
function shortDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('fr-FR');
}

/** Manifest type (device when unknown). */
function typeOf(integ) {
  const t = mine.features[integ.id]?.type;
  return t && TYPE_LABELS[t] ? t : 'device';
}

function mineMatches(integ, { ignorePhase = false } = {}) {
  if (!ignorePhase) {
    if (mine.phase === 'missing') {
      if (!mine.features[integ.id]?.missing?.length) return false;
    } else if (mine.phase === 'pending') {
      if (!canFinish(integ)) return false;
    } else if (mine.phase && phaseOf(integ) !== mine.phase) {
      return false;
    }
  }
  if (mine.type && typeOf(integ) !== mine.type) return false;
  if (mine.scope === 'own' && !isOwnRepo(integ)) return false;
  if (mine.scope === 'shared' && isOwnRepo(integ)) return false;
  const q = normalize(mine.search.trim());
  if (!q) return true;
  return [integ.displayName, integ.repoName, integ.owner, integ.launchedBy?.username].some((v) => normalize(v ?? '').includes(q));
}

/** « Scènes et widgets » cell: own triggers, actions and widgets (read from the manifest). */
function featCell(integ) {
  if (integ.simulate || !integ.repoCreated) return h('span', { class: 'muted small' }, '—');
  const f = mine.features[integ.id];
  if (!f) return h('span', { class: 'muted small' }, mine.featuresError ? '?' : 'lecture…');
  if (f.gone) return h('span', { class: 'feat feat-missing', title: f.error }, 'Dépôt supprimé');
  if (f.error && /^Limite (d'appels|secondaire)|injoignable/.test(f.error)) return h('span', { class: 'muted small', title: f.error }, 'GitHub indisponible');
  if (f.error) return h('span', { class: 'muted small', title: f.error }, 'Manifeste illisible');
  if (f.applies === false) {
    return h('span', { class: 'muted small', title: `Intégration de type « ${f.type} » : Gladys n’a ni déclencheurs, ni actions de scène, ni widgets pour ce type` }, 'Sans objet');
  }
  const keys = ['scene_triggers', 'scene_actions', 'widgets'];
  const lacking = keys.filter((k) => !(f[k]?.count > 0));
  const detail = keys.map((k) => `${FEATURE_LABELS[k][0]} : ${f[k]?.count ? f[k].keys.join(', ') : 'aucun'}`).join('\n');
  // Not a device integration (communication, weather…): optional, never « missing ».
  if (f.required === false && lacking.length === keys.length) {
    return h('span', { class: 'muted small', title: `Intégration de type « ${f.type} » : déclencheurs, actions de scène et widgets facultatifs` }, 'Facultatif');
  }
  if (lacking.length && f.required !== false) {
    const names = lacking.map((k) => FEATURE_LABELS[k][0].toLowerCase());
    const text = lacking.length === 3 ? 'Aucun décl., action ni widget' : `${names.join(', ')} manquant${lacking.length > 1 ? 's' : ''}`;
    return h('span', { class: 'feat feat-missing', title: detail }, text.charAt(0).toUpperCase() + text.slice(1));
  }
  const n = (k) => f[k].count;
  return h('span', { class: 'feat feat-ok', title: detail }, `${n('scene_triggers')} décl. · ${n('scene_actions')} act. · ${n('widgets')} widget${n('widgets') > 1 ? 's' : ''}`);
}

/** « Langues » cell: texts of the manifest without German or Spanish. */
function langCell(integ) {
  const f = mine.features[integ.id];
  if (!f || f.error) return h('span', { class: 'muted small' }, '—');
  const n = f.translations?.count ?? 0;
  return n
    ? h('span', { class: 'feat feat-missing', title: `Sans allemand ou espagnol : ${f.translations.paths.join(', ')}` }, `${n} texte${n > 1 ? 's' : ''} manquant${n > 1 ? 's' : ''}`)
    : h('span', { class: 'feat feat-ok', title: 'Tous les textes du manifeste en en, fr, de et es' }, h('span', { 'aria-hidden': 'true' }, '✓'), h('span', { class: 'visually-hidden' }, 'complètes'));
}

/** « Transport · pays » cell. */
function transportCell(integ) {
  const f = mine.features[integ.id];
  if (!f || f.error) return h('span', { class: 'muted small' }, '—');
  const transports = f.transports?.length ? f.transports.join(' + ') : '—';
  const countries = f.countries?.length ? f.countries.join(', ') : 'Tous pays';
  return h('span', { class: 'small', title: f.countries?.length ? 'countries du manifeste' : 'Pas de countries : visible dans tous les pays' }, `${transports} · ${countries}`);
}

/** Claude's work on the integration: pull request, request, queue, « Terminer » state. */
function claudeLine(integ) {
  const f = mine.features[integ.id];
  if (!f || f.error) return null;
  const parts = [
    f.where === 'pr' && f.pr ? extLink(f.pr.url, `PR #${f.pr.number} en cours`) : null,
    f.where === 'branch' && f.branch ? h('span', { title: 'Travail de Claude pas encore sur la branche principale : « Terminer » ouvre la pull request' }, `branche ${f.branch}`) : null,
    f.request ? (f.request.url ? extLink(f.request.url, `demandé à Claude le ${formatDate(f.request.at)}`) : `demandé à Claude le ${formatDate(f.request.at)}`) : null,
    f.queued ? h('span', { title: 'Une demande à la fois par abonnement Claude : envoyée quand Claude a fini la précédente' }, `en file d’attente depuis ${formatDate(f.queued.at)}`) : null,
    f.queueError ? h('span', { class: 'mine-error', title: formatDate(f.queueError.at) }, `demande non envoyée : ${f.queueError.message}`) : null,
    f.finish && f.request?.pending ? h('span', { title: `vérifié le ${formatDate(f.finish.at)}` }, `${f.finish.text}${f.follow ? ' (suivi automatique)' : ''}`) : null,
  ].filter(Boolean);
  if (!parts.length) return null;
  return h('div', { class: 'mine-claude muted small' }, parts.flatMap((p, i) => (i ? [' · ', p] : [p])));
}

/** Posts the @claude request; returns true when done. */
async function askFeatures(integ, button, { quiet = false } = {}) {
  if (button) button.disabled = true;
  try {
    const done = await api(`launches/${integ.id}/features/request`, { method: 'POST' });
    if (done.simulated) {
      if (!quiet) notify('Mode simulation : rien n’a été envoyé.', { tone: 'warn' });
      return false;
    }
    mine.features[integ.id] = { ...mine.features[integ.id], request: done.request };
    return true;
  } catch (err) {
    if (!quiet) notifyError(err.message);
    if (button) button.disabled = false;
    return false;
  }
}

function mineRow(integ) {
  const repoUrl = integ.links?.repo || (integ.repoCreated ? `https://github.com/${integ.owner}/${integ.repoName}` : null);
  // One strong button per row: « Terminer » when Claude's work waits, else the first request.
  const finishable = canFinish(integ);
  const askButton = canAskFeatures(integ)
    ? h(
        'button',
        {
          class: `button small${mine.features[integ.id].request || finishable ? '' : ' button-primary'}`,
          type: 'button',
          title: 'Met à jour CLAUDE.md et demande à Claude, dans l’issue de suivi, d’ajouter ce qui manque (et de vérifier transports et countries)',
          onclick: async (e) => {
            const missing = mine.features[integ.id].missing.map((k) => FEATURE_LABELS[k][1]).join(', ');
            const button = e.currentTarget;
            if (!(await ask(`Demander à Claude d’ajouter à « ${integ.displayName} » : ${missing} ?`, { ok: 'Demander à Claude' }))) return;
            if (await askFeatures(integ, button)) renderMineList();
          },
        },
        mine.features[integ.id].request ? 'Redemander' : 'Demander à Claude',
      )
    : null;
  const finish = finishable
    ? h(
        'button',
        {
          class: 'button small button-primary',
          type: 'button',
          title: 'Ouvre la pull request de Claude, lance sa CI, la fusionne quand elle est verte, puis publie la nouvelle version (suivi automatique toutes les 2 minutes)',
          onclick: async (e) => {
            const button = e.currentTarget;
            button.disabled = true;
            try {
              notify(await finishOne(integ), { title: integ.displayName, tone: 'ok' });
              await loadMineFeatures({ force: true });
            } catch (err) {
              notifyError(err.message);
              button.disabled = false;
            }
          },
        },
        'Terminer',
      )
    : null;
  // Removed from the list only: nothing is done on GitHub (simulation, repository
  // deleted on GitHub, or a duplicate / a repository not to follow here).
  const gone = !integ.simulate && Boolean(mine.features[integ.id]?.gone);
  const forget = h(
    'button',
    {
      class: 'button small button-ghost',
      type: 'button',
      title: integ.simulate || gone ? null : 'Retire l’intégration de cette liste. Le dépôt reste sur GitHub, rien n’y est changé.',
      onclick: async () => {
        const question = integ.simulate
          ? `Oublier la simulation « ${integ.displayName} » ?`
          : gone
            ? `Le dépôt ${integ.owner}/${integ.repoName} n’existe plus sur GitHub. Retirer « ${integ.displayName} » de la liste ?`
            : `Retirer « ${integ.displayName} » de la liste ?\n\nLe dépôt ${integ.owner}/${integ.repoName} reste sur GitHub : rien n’y est changé. ` +
              'L’appli ne le suit plus (Claude, publication, issues et PR). Vous pourrez le reprendre avec « Importer » : il y sera décoché.';
        if (!(await ask(question, { ok: integ.simulate ? 'Oublier' : 'Retirer', danger: true }))) return;
        try {
          await api(`launches/${integ.id}`, { method: 'DELETE' });
          showMine();
        } catch (err) {
          notifyError(err.message);
        }
      },
    },
    integ.simulate ? 'Oublier' : 'Retirer',
  );
  const own = isOwnRepo(integ);
  const type = typeOf(integ);
  return h(
    'tr',
    { class: own ? 'mine-row' : 'mine-row is-shared' },
    h(
      'td',
      {},
      h(
        'div',
        { class: 'mine-cell-main' },
        h('span', { class: `mine-avatar phase-${phaseOf(integ)}`, 'aria-hidden': 'true', title: PHASES[phaseOf(integ)] }, (integ.displayName || '?').trim().charAt(0).toUpperCase()),
        h(
          'div',
          { class: 'mine-main' },
          h(
            'div',
            { class: 'mine-title' },
            h('a', { href: `#/suivi/${integ.id}`, class: 'mine-name' }, integ.displayName),
            mine.features[integ.id] && !mine.features[integ.id].error ? h('span', { class: `tag tag-${type}` }, TYPE_LABELS[type]) : null,
            own ? null : h('span', { class: 'tag tag-shared', title: `Dépôt de ${integ.owner} : vous y êtes collaborateur` }, `Collaborateur · ${integ.owner}`),
          ),
          h(
            'span',
            { class: 'muted small' },
            `${integ.owner}/${integ.repoName} · ${shortDate(integ.createdAt)}${integ.launchedBy && !integ.launchedBy.virtual ? ` · par ${integ.launchedBy.username}` : ''}`,
          ),
        ),
      ),
    ),
    h(
      'td',
      {},
      h(
        'div',
        { class: 'mine-state' },
        phaseBadge(integ),
        integ.simulate ? h('span', { class: 'badge badge-warn' }, 'Simulation') : null,
      ),
      claudeLine(integ),
    ),
    h('td', { 'data-label': 'Scènes et widgets' }, featCell(integ)),
    h('td', { 'data-label': 'Langues' }, langCell(integ)),
    h('td', { 'data-label': 'Transport · pays' }, transportCell(integ)),
    h(
      'td',
      { class: 'mine-actions-cell' },
      h(
        'div',
        { class: 'mine-actions' },
        finish,
        askButton,
        h('a', { href: `#/suivi/${integ.id}` }, 'Suivi'),
        repoUrl && !integ.simulate ? h('a', { href: repoUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Dépôt ↗') : null,
        forget,
      ),
    ),
  );
}

const MINE_PAGE_SIZE = 25;

/**
 * Phones: the filter tabs scroll sideways. A fade on the right says « there is more »,
 * and the selected tab is brought into view.
 */
function scrollHint(bar) {
  const update = () => {
    bar.classList.toggle('has-more', bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 2);
  };
  if (!bar.dataset.hint) {
    bar.dataset.hint = '1';
    bar.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update, { passive: true });
  }
  const current = bar.querySelector('[aria-pressed="true"]');
  if (current && bar.scrollWidth > bar.clientWidth) {
    bar.scrollLeft = current.offsetLeft - (bar.clientWidth - current.offsetWidth) / 2;
  }
  update();
}

/** Filter tabs, table and pages: redrawn when filters or features change. */
function renderMineList() {
  const host = document.getElementById('mine-list');
  if (!host) return;
  const list = mine.list;
  const base = list.filter((i) => mineMatches(i, { ignorePhase: true }));
  const count = (phase) => base.filter((i) => phaseOf(i) === phase).length;
  // Nothing to read (simulations only) or read failed: show a number, not an endless « … ».
  const featuresRead = Object.keys(mine.features).length > 0 || Boolean(mine.featuresError)
    || !list.some((i) => !i.simulate && i.repoCreated);
  const tabs = [
    { key: '', label: 'Toutes', n: base.length },
    { key: 'missing', label: 'À compléter', n: featuresRead ? base.filter((i) => mine.features[i.id]?.missing?.length).length : '…' },
    { key: 'pending', label: 'Mise à jour à publier', n: base.filter(canFinish).length, optional: true },
    { key: 'running', label: 'En cours', n: count('running'), optional: true },
    { key: 'dev', label: 'En développement', n: count('dev') },
    { key: 'published', label: 'Publiées', n: count('published') },
    { key: 'error', label: 'En erreur', n: count('error') },
    { key: 'simulation', label: 'Simulations', n: count('simulation'), optional: true },
  ].filter((t) => !t.optional || t.n || mine.phase === t.key);
  const tabsHost = document.getElementById('mine-tabs');
  if (tabsHost) {
    tabsHost.replaceChildren(
      ...tabs.map((t) =>
        h(
          'button',
          {
            type: 'button',
            class: 'seg-item',
            'aria-pressed': String(mine.phase === t.key),
            onclick: () => {
              mine.phase = t.key;
              mine.page = 0;
              renderMineList();
            },
          },
          t.label,
          h('span', { class: `seg-count${t.key === 'error' && t.n ? ' is-error' : ''}` }, String(t.n)),
        ),
      ),
    );
    scrollHint(tabsHost);
  }
  const scopeSelect = document.getElementById('mine-scope');
  if (scopeSelect) {
    const own = list.filter(isOwnRepo).length;
    scopeSelect.options[1].textContent = `Les miens (${own})`;
    scopeSelect.options[2].textContent = `En collaboration (${list.length - own})`;
  }
  const meta = document.getElementById('mine-meta');
  if (meta) {
    const shared = list.filter((i) => !isOwnRepo(i)).length;
    meta.textContent = `${list.length} intégration${list.length > 1 ? 's' : ''}${shared ? ` · ${list.length - shared} à ${mine.owner ?? 'vous'} · ${shared} en collaboration` : ''}`;
  }
  updateTodo();

  const shown = list.filter((i) => mineMatches(i));
  const pages = Math.max(1, Math.ceil(shown.length / MINE_PAGE_SIZE));
  mine.page = Math.min(mine.page ?? 0, pages - 1);
  const slice = shown.slice(mine.page * MINE_PAGE_SIZE, (mine.page + 1) * MINE_PAGE_SIZE);
  const go = (page) => () => {
    mine.page = page;
    renderMineList();
    host.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  if (!list.length) {
    host.replaceChildren(emptyState('inbox', 'Aucune intégration pour l’instant', 'Choisissez une idée libre dans le ', h('a', { href: '#/' }, 'tableau de bord'), ', ou importez vos dépôts existants.'));
    return;
  }
  host.replaceChildren(
    mine.featuresError ? h('div', { class: 'alert alert-warn' }, `Manifestes non lus : ${mine.featuresError}`) : '',
    shown.length
      ? h(
          'div',
          { class: 'mine-table-box' },
          h(
            'table',
            { class: 'mine-table' },
            h(
              'thead',
              {},
              h('tr', {}, ['Intégration', 'État', 'Scènes et widgets', 'Langues', 'Transport · pays', ''].map((label, i) => h('th', { scope: 'col', class: i === 5 ? 'mine-actions-cell' : null }, label || h('span', { class: 'visually-hidden' }, 'Actions')))),
            ),
            h('tbody', {}, slice.map(mineRow)),
          ),
          h(
            'div',
            { class: 'mine-pager' },
            h('span', { class: 'muted small' }, `${mine.page * MINE_PAGE_SIZE + 1}–${mine.page * MINE_PAGE_SIZE + slice.length} sur ${shown.length}`),
            pages > 1
              ? h(
                  'span',
                  { class: 'row' },
                  h('button', { class: 'button small', type: 'button', disabled: mine.page === 0, onclick: go(mine.page - 1) }, 'Précédent'),
                  h('span', { class: 'muted small' }, `Page ${mine.page + 1} / ${pages}`),
                  h('button', { class: 'button small', type: 'button', disabled: mine.page >= pages - 1, onclick: go(mine.page + 1) }, 'Suivant'),
                )
              : null,
          ),
        )
      : emptyState('inbox', 'Aucune intégration ne correspond à ces filtres'),
  );
}

const IMPORT_TABS = {
  owner: { label: 'Mon compte', path: 'import/candidates' },
  shared: { label: 'Avec mes droits', path: 'import/candidates?scope=shared' },
  invites: { label: 'Invitations', path: 'import/invitations' },
};

function closeImport() {
  document.getElementById('import-drawer')?.remove();
  document.getElementById('import-button')?.setAttribute('aria-expanded', 'false');
  document.removeEventListener('keydown', importEscape);
}

function importEscape(e) {
  if (e.key === 'Escape') closeImport();
}

window.addEventListener('hashchange', closeImport);

/**
 * « Importer des dépôts existants », in a panel on the right over the page:
 * the target account, other accounts where I can push, and the invitations
 * to collaborate waiting on GitHub.
 */
function showImport(tab) {
  if (document.getElementById('import-drawer')) {
    if (typeof tab !== 'string') return closeImport();
    document.querySelector(`#import-drawer [data-tab="${tab}"]`)?.click();
    return;
  }
  const trigger = document.getElementById('import-button');
  trigger?.setAttribute('aria-expanded', 'true');
  const body = h('div', { class: 'drawer-body', role: 'tabpanel' });
  const tabButtons = Object.entries(IMPORT_TABS).map(([key, t]) =>
    h('button', { type: 'button', role: 'tab', class: 'import-tab', dataset: { tab: key }, onclick: () => select(key) }, h('span', {}, t.label), h('span', { class: 'tab-count' })),
  );
  const select = (key) => {
    mine.importTab = key;
    for (const b of tabButtons) b.setAttribute('aria-selected', String(b.dataset.tab === key));
    renderImportTab(key, body, tabButtons);
  };
  const drawer = h(
    'div',
    { id: 'import-drawer', class: 'drawer-layer' },
    h('div', { class: 'drawer-backdrop', onclick: closeImport }),
    h(
      'aside',
      { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'import-title' },
      h(
        'div',
        { class: 'drawer-head' },
        h('div', { class: 'import-head' },
          h('h2', { id: 'import-title' }, 'Importer des dépôts'),
          h('button', { class: 'button small icon-button', type: 'button', 'aria-label': 'Fermer', onclick: closeImport }, icon('close'))),
        h('p', { class: 'muted small' }, 'Intégrations Gladys pas encore suivies ici. Après l’import : Demander à Claude, Terminer, publication et forum.'),
        h('div', { class: 'import-tabs', role: 'tablist' }, tabButtons),
      ),
      body,
    ),
  );
  document.body.append(drawer);
  document.addEventListener('keydown', importEscape);
  select(typeof tab === 'string' ? tab : mine.importTab ?? 'owner');
  tabButtons.find((b) => b.dataset.tab === mine.importTab)?.focus();
  // Counts on the tabs, even for the ones not open.
  for (const key of Object.keys(IMPORT_TABS)) {
    if (key === mine.importTab) continue;
    api(IMPORT_TABS[key].path)
      .then((d) => setTabCount(tabButtons, key, key === 'invites' ? d.invitations.length : d.candidates.length), () => {});
  }
}

function setTabCount(tabButtons, key, n) {
  const b = tabButtons.find((t) => t.dataset.tab === key);
  if (b) b.querySelector('.tab-count').textContent = n ? String(n) : '';
}

async function renderImportTab(key, body, tabButtons, { refresh = false } = {}) {
  body.replaceChildren(loading(key === 'invites' ? 'Lecture des invitations GitHub…' : 'Recherche des intégrations Gladys sur GitHub…'));
  let found;
  try {
    const path = IMPORT_TABS[key].path;
    found = await api(refresh ? `${path}${path.includes('?') ? '&' : '?'}refresh=1` : path);
  } catch (err) {
    if (mine.importTab === key) body.replaceChildren(errorBox(err.message));
    return;
  }
  if (mine.importTab !== key) return; // another tab chosen meanwhile
  if (key === 'invites') {
    setTabCount(tabButtons, 'invites', found.invitations.length);
    body.replaceChildren(invitationsView(found.invitations, () => renderImportTab(key, body, tabButtons)));
    return;
  }
  setTabCount(tabButtons, key, found.candidates.length);
  body.replaceChildren(importChooser(found, () => renderImportTab(key, body, tabButtons, { refresh: true })));
}

/** Invitations to collaborate: accepted one by one or all at once; the repositories then show in « Avec mes droits ». */
function invitationsView(invitations, reload) {
  const intro = h('p', { class: 'muted small' },
    'Invitations à collaborer en attente sur GitHub (les dépôts gladys-… en premier). Une fois acceptées, les intégrations apparaissent dans l’onglet « Avec mes droits ».');
  if (!invitations.length) return h('div', {}, intro, emptyState('inbox', 'Aucune invitation en attente'));
  const accept = async (inv, button) => {
    button.disabled = true;
    button.textContent = 'Acceptation…';
    try {
      await api(`import/invitations/${inv.id}/accept`, { method: 'POST' });
      return true;
    } catch (err) {
      notifyError(`${inv.repo} : ${err.message}`);
      button.disabled = false;
      button.textContent = 'Accepter';
      return false;
    }
  };
  const rows = invitations.map((inv) => {
    const button = h('button', { class: 'button small', type: 'button', disabled: inv.expired }, inv.expired ? 'Expirée' : 'Accepter');
    button.addEventListener('click', async () => {
      if (await accept(inv, button)) {
        notify(`Invitation acceptée : ${inv.repo}`, { tone: 'ok' });
        reload();
        loadInvitations();
      }
    });
    const rights = inv.permissions ? ` · droit ${inv.permissions}` : '';
    return {
      inv,
      button,
      el: h('li', { class: 'invite' },
        h('div', {}, h('strong', {}, inv.repo), inv.gladys ? null : h('span', { class: 'badge' }, 'pas gladys-…'),
          h('div', { class: 'muted small' }, `${inv.inviter ? `invité par ${inv.inviter}` : 'invitation'}${rights}${inv.private ? ' · privé' : ''}${inv.createdAt ? ` · le ${formatDate(inv.createdAt)}` : ''}`)),
        h('div', { class: 'invite-actions' }, inv.url ? extLink(inv.url, 'Voir') : null, button)),
    };
  });
  const open = rows.filter((r) => !r.inv.expired && r.inv.gladys);
  const all = open.length > 1
    ? h('button', { class: 'button button-primary', type: 'button' }, icon('download'), `Accepter les ${open.length} invitations gladys-…`)
    : null;
  all?.addEventListener('click', async () => {
    all.disabled = true;
    let ok = 0;
    for (const [i, r] of open.entries()) {
      // A short pause between two accepts: GitHub limits writes close together.
      if (i) await new Promise((resolve) => setTimeout(resolve, 1500));
      all.textContent = `Acceptation ${i + 1} / ${open.length}…`;
      if (await accept(r.inv, r.button)) ok += 1;
    }
    notify(`${ok} invitation(s) acceptée(s) sur ${open.length}.`, { tone: ok === open.length ? 'ok' : 'warn' });
    reload();
    loadInvitations();
  });
  return h('div', {}, intro, h('ul', { class: 'invite-list' }, rows.map((r) => r.el)), all ? h('div', { class: 'import-foot' }, all) : null);
}

/** Checkboxes of the repositories to import, then the import in batches of 10. */
function importChooser(found, refresh) {
  // gladys-… repositories not offered (no manifest, read error): listed, never silently dropped.
  const skipped = found.skipped?.length
    ? h('details', { class: 'small import-skipped' },
        h('summary', {}, `${found.skipped.length} dépôt${found.skipped.length > 1 ? 's' : ''} non proposé${found.skipped.length > 1 ? 's' : ''} : voir pourquoi`),
        h('ul', {}, found.skipped.map((s) => h('li', {}, h('strong', {}, s.repo), ` : ${s.reason}`))))
    : null;
  const shared = found.scope === 'shared';
  const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;
  const seen = found.seen ?? 0;
  const offered = found.candidates.length;
  const notOffered = found.skipped?.length ?? 0;
  // Counts that add up: seen = offered + not offered (+ imported since the list was read).
  const counts = `${shared ? 'Votre jeton voit' : 'Il y a'} ${plural(seen, 'dépôt')} gladys-…${shared ? ' d’autres comptes' : ''} : ${offered} à importer, ${notOffered} non proposé${notOffered > 1 ? 's' : ''}${notOffered ? ' (raison en bas)' : ''}${found.imported ? `, ${found.imported} importé${found.imported > 1 ? 's' : ''} depuis` : ''}.`;
  const intro = h('div', {},
    h('p', { class: 'muted small' },
      shared
        ? `Dépôts d’autres comptes que ${found.owner} sur lesquels votre jeton GitHub peut pousser (collaborateur, membre d’une organisation). Ils seront marqués « Collaborateur » dans la liste.`
        : `Dépôts de ${found.owner} pas encore suivis ici. Une intégration déjà publiée sera annoncée comme mise à jour.`),
    h('p', { class: 'small' }, counts, ' ',
      h('span', { class: 'muted' }, found.fetchedAt ? `Liste de ${fmtTime(found.fetchedAt)}. ` : ''),
      refresh ? h('button', { class: 'button button-ghost small', type: 'button', onclick: refresh }, 'Actualiser') : null),
    found.truncated
      ? h('div', { class: 'alert alert-warn small' },
          `Liste coupée : GitHub montre plus de ${found.maxRepos ?? 3000} dépôts à ce jeton, les suivants ne sont pas lus. Certaines intégrations peuvent donc manquer ici.`)
      : null);
  const fineGrained = shared && found.fineGrained
    ? h('div', { class: 'alert alert-warn small' },
        'Votre jeton GitHub est fine-grained : GitHub ne lui montre que les dépôts de son propriétaire, jamais ceux d’autres comptes. Pour voir les dépôts en collaboration, utilisez un jeton classique (ghp_…) avec les scopes repo et workflow (voir le README, « Accepter les invitations »).')
    : null;
  if (!found.candidates.length) {
    return h('div', {}, intro, fineGrained,
      emptyState('inbox', 'Rien à importer', shared ? 'Aucune autre intégration Gladys avec vos droits : voyez aussi l’onglet « Invitations ».' : `Toutes les intégrations Gladys de ${found.owner} sont déjà dans la liste.`),
      skipped);
  }
  // Removed from « Mes intégrations » on purpose (« Retirer »): offered, but not checked.
  const boxes = found.candidates.map((c) => ({ c, input: h('input', { type: 'checkbox', checked: !c.removed }) }));
  // Filter of the list: hides rows, never unchecks them.
  const filter = h('input', {
    type: 'search',
    placeholder: 'Filtrer la liste…',
    'aria-label': 'Filtrer la liste',
    oninput: (e) => {
      const q = normalize(e.target.value.trim());
      for (const b of boxes) b.input.closest('li').hidden = Boolean(q) && !normalize(`${b.c.displayName} ${b.c.owner}/${b.c.repoName}`).includes(q);
    },
  });
  const secret = h('input', { type: 'checkbox' });
  const go = h('button', { class: 'button button-primary', type: 'button' }, icon('download'), h('span', {}, ''));
  const goText = go.lastChild;
  const counter = h('span', { class: 'muted small' });
  const refreshLabel = () => {
    const n = boxes.filter((b) => b.input.checked).length;
    goText.textContent = n ? `Importer ${n > 1 ? `les ${n} dépôts` : 'le dépôt'}` : 'Rien de coché';
    counter.textContent = `${n} / ${boxes.length} coché${n > 1 ? 's' : ''}`;
    go.disabled = !n;
  };
  const checkAll = (value) => () => {
    for (const b of boxes) b.input.checked = value;
    refreshLabel();
  };
  for (const b of boxes) b.input.addEventListener('change', refreshLabel);
  go.addEventListener('click', async () => {
    const repos = boxes.filter((b) => b.input.checked).map((b) => `${b.c.owner}/${b.c.repoName}`);
    go.disabled = true;
    for (const b of boxes) b.input.disabled = true;
    const progress = h('progress', { class: 'import-progress', max: repos.length, value: 0 });
    counter.replaceWith(progress);
    // Small batches: a long request could be cut, and every repository gets its line.
    const results = [];
    for (let i = 0; i < repos.length; i += 10) {
      const batch = repos.slice(i, i + 10);
      goText.textContent = `Import en cours… ${Math.min(i + batch.length, repos.length)} / ${repos.length}`;
      try {
        const done = await api('import', { method: 'POST', body: { repos: batch, claudeSecret: secret.checked } });
        results.push(...done.results);
        // GitHub limit reached: the next batches are not sent (every call would fail).
        if (done.stopped) {
          results.push(...repos.slice(i + 10).map((repo) => ({ repo, status: 'error', notTried: true, message: `non tenté : ${done.stopped}` })));
          break;
        }
      } catch (err) {
        results.push(...batch.map((repo) => ({ repo, status: 'error', message: err.message })));
      }
      progress.value = Math.min(i + batch.length, repos.length);
    }
    const count = (status) => results.filter((r) => r.status === status).length;
    const errors = count('error');
    const notTried = results.filter((r) => r.notTried).length;
    notify(
      [
        `${count('imported')} importé(s), ${count('skipped')} déjà présent(s), ${errors} en erreur${notTried ? ` (dont ${notTried} non tenté${notTried > 1 ? 's' : ''} : relancez l’import après la remise à zéro, les dépôts déjà importés seront ignorés)` : ''}.`,
        ...results.map((r) => `${r.status === 'imported' ? '✓' : r.status === 'skipped' ? '–' : '✗'} ${r.repo} : ${r.message}`),
      ].join('\n'),
      { title: 'Import', tone: errors ? 'warn' : 'ok' },
    );
    closeImport();
    showMine();
  });
  refreshLabel();
  return h(
    'div',
    {},
    intro,
    fineGrained,
    boxes.length > 8 ? filter : null,
    h('div', { class: 'import-tools' },
      counter,
      h('button', { class: 'button button-ghost small', type: 'button', onclick: checkAll(true) }, 'Tout cocher'),
      h('button', { class: 'button button-ghost small', type: 'button', onclick: checkAll(false) }, 'Tout décocher')),
    h('ul', { class: 'import-list' }, boxes.map(({ c, input }) =>
      h('li', {}, h('label', {}, input, h('strong', {}, c.displayName),
        c.removed ? h('span', { class: 'badge badge-warn', title: 'Retiré de « Mes intégrations » : cochez-le pour le reprendre' }, 'Retiré') : null,
        h('span', { class: 'muted small' }, `${c.owner}/${c.repoName}${c.version ? ` · v${c.version}` : ''}${c.private ? ' · privé' : ''}`))))),
    skipped,
    h('label', { class: 'small import-secret' }, secret, ' Enregistrer mon jeton Claude comme secret CLAUDE_CODE_OAUTH_TOKEN des dépôts qui ont claude.yml (remplace le secret actuel)'),
    h('div', { class: 'import-foot' }, go),
  );
}

async function loadMineFeatures({ force = false } = {}) {
  if (!mine.list.some((i) => !i.simulate && i.repoCreated)) return;
  try {
    mine.features = await api(`features${force ? '?force=1' : ''}`);
    mine.featuresError = null;
  } catch (err) {
    mine.featuresError = err.message;
  }
  renderMineList();
}

async function showMine() {
  closeStream();
  closeImport();
  const refreshButton = h(
    'button',
    {
      class: 'button',
      type: 'button',
      onclick: async (e) => {
        const button = e.currentTarget;
        button.disabled = true;
        try {
          mine.list = await api('launches');
          renderMineList();
          await loadMineFeatures({ force: true });
          renderForumBatch();
          renderWatchReminders();
          loadInvitations();
        } catch (err) {
          notifyError(err.message);
        } finally {
          button.disabled = false;
        }
      },
    },
    icon('refresh'),
    'Actualiser',
  );
  const importButton = h(
    'button',
    {
      id: 'import-button',
      class: 'button button-primary',
      type: 'button',
      'aria-expanded': 'false',
      'aria-haspopup': 'dialog',
      title: 'Ajouter des intégrations Gladys de GitHub pas lancées depuis l’appli : votre compte, les dépôts où vous êtes collaborateur, vos invitations',
      onclick: showImport,
    },
    icon('download'),
    'Importer',
  );
  const head = () => pageHead({ title: 'Mes intégrations', actions: [refreshButton, importButton], meta: h('span', { id: 'mine-meta' }) });
  setView(head(), loading());
  try {
    mine.list = await api('launches');
  } catch (err) {
    setView(head(), errorBox(err.message));
    return;
  }
  // Owner unknown (GitHub did not answer at login): asked again, or the « Les miens » filter would keep everything.
  if (!state.status?.owner) state.status = await api('status').catch(() => state.status);
  mine.owner = state.status?.owner ?? null;
  const batches = await api('batches').catch(() => []);
  const batchList = batches.length
    ? h('section', { class: 'panel' },
        h('h2', {}, 'Lots récents'),
        h('ul', { class: 'list' }, batches.map((b) =>
          h('li', {},
            h('span', { class: 'list-main' },
              h('a', { href: `#/lot/${b.id}` }, `Lot de ${b.launches.length} : ${b.launches.map((l) => l.displayName).join(', ')}`),
              h('span', { class: 'muted small' }, ` ${formatDate(b.createdAt)}${b.simulate ? ' · simulation' : ''}`)),
            statusBadge(b.status === 'done' ? 'done' : 'running', OVERALL_LABELS)))))
    : null;
  const refilter = () => {
    mine.page = 0;
    renderMineList();
  };
  const search = h('input', {
    type: 'search',
    placeholder: 'Rechercher (nom, dépôt, personne…)',
    value: mine.search,
    'aria-label': 'Rechercher',
    oninput: (e) => {
      mine.search = e.target.value;
      refilter();
    },
  });
  const typeSelect = h(
    'select',
    { 'aria-label': 'Type', onchange: (e) => { mine.type = e.target.value; refilter(); } },
    h('option', { value: '' }, 'Type : tous'),
    Object.entries(TYPE_LABELS).map(([key, label]) => h('option', { value: key, selected: mine.type === key }, key === 'ai' ? label : `${label}s`)),
  );
  const scopeSelect = h(
    'select',
    { id: 'mine-scope', 'aria-label': 'Dépôts', onchange: (e) => { mine.scope = e.target.value; refilter(); } },
    h('option', { value: '' }, 'Dépôts : tous'),
    h('option', { value: 'own', selected: mine.scope === 'own' }, 'Les miens'),
    h('option', { value: 'shared', selected: mine.scope === 'shared' }, 'En collaboration'),
  );
  mine.todo = {};
  const why = h(
    'p',
    { class: 'todo-why muted small', hidden: true },
    'Sans déclencheurs ni widgets, une intégration d’appareil ne sert ni dans les scènes ni sur les tableaux de bord (les calendriers et l’IA n’en ont pas). Les textes du manifeste doivent aussi exister en allemand et en espagnol. ',
    '« Demander à Claude » met à jour CLAUDE.md du dépôt et écrit à Claude dans l’issue de suivi ; en lot, les demandes partent une à la fois par abonnement Claude. ',
    'Quand Claude a fini, « Terminer » ouvre sa pull request, la fusionne quand la CI est verte, puis publie la nouvelle version : l’appli suit ensuite toute seule.',
  );
  const todo = h(
    'section',
    { id: 'mine-todo', class: 'todo-box', hidden: true, 'aria-labelledby': 'todo-title' },
    h('div', { class: 'todo-head' },
      h('h2', { id: 'todo-title' }, 'À faire ', h('span', { class: 'muted', id: 'todo-count' })),
      h('button', { class: 'link-button small', type: 'button', onclick: () => { why.hidden = !why.hidden; } }, 'Pourquoi ces actions ?')),
    why,
    h('div', { id: 'todo-rows' }),
    h('div', { id: 'watch-reminders', class: 'todo-detail', hidden: mine.todoOpen !== 'watch' }),
    h('div', { id: 'forum-batch', class: 'todo-detail', hidden: mine.todoOpen !== 'forum' }),
  );
  setView(
    head(),
    todo,
    mine.list.length
      ? h('div', { class: 'mine-filters' },
          h('div', { class: 'seg', id: 'mine-tabs', role: 'group', 'aria-label': 'Filtrer par état' }),
          h('div', { class: 'mine-filters-right' }, search, typeSelect, scopeSelect))
      : null,
    h('div', { id: 'mine-list' }),
    batchList,
  );
  renderMineList();
  renderForumBatch();
  renderWatchReminders();
  loadMineFeatures();
  loadInvitations();
}

/** Invitations to collaborate waiting on GitHub: a line of « À faire » (silent when GitHub refuses). */
function loadInvitations() {
  api('import/invitations')
    .then((d) => {
      mine.todo.invites = d.invitations.filter((i) => !i.expired).length;
      updateTodo();
    })
    .catch(() => {});
}

/**
 * « Security alerts » of GitHub's custom Watch: no API can turn it on, so the
 * new repositories are listed here until they are marked as done.
 */
async function renderWatchReminders() {
  const host = document.getElementById('watch-reminders');
  if (!host) return;
  let list;
  try {
    list = await api('watch-reminders');
  } catch (err) {
    host.replaceChildren(errorBox(err.message));
    return;
  }
  mine.todo.watch = list.length;
  updateTodo();
  if (!list.length) {
    host.replaceChildren();
    return;
  }
  const done = async (body, button) => {
    button.disabled = true;
    try {
      await api('watch-reminders/done', { method: 'POST', body });
      renderWatchReminders();
    } catch (err) {
      notifyError(err.message);
      button.disabled = false;
    }
  };
  const n = list.length;
  host.replaceChildren(
    h('section', { class: 'panel' },
      h('h2', {}, `Alertes de sécurité à activer sur GitHub : ${n} dépôt${n > 1 ? 's' : ''}`),
      h('p', { class: 'muted small' },
        'GitHub ne permet pas de le faire automatiquement (et pas du tout avec un jeton fine-grained). Pour chaque dépôt : ouvrez-le, cliquez sur ',
        h('strong', {}, 'Watch'), ' → ', h('strong', {}, 'Custom'), ', cochez ', h('strong', {}, 'Issues'), ', ', h('strong', {}, 'Pull requests'),
        ' et ', h('strong', {}, 'Security alerts'), ', puis ', h('strong', {}, 'Apply'), '. Cliquez ensuite sur « Fait ».'),
      h('ul', { class: 'list' }, list.map((r) =>
        h('li', {},
          h('span', { class: 'list-main' },
            h('strong', {}, r.displayName),
            h('span', { class: 'muted small' }, ` ${r.repo}`)),
          h('span', { class: 'row' },
            extLink(r.url, 'Ouvrir le dépôt'),
            h('button', { class: 'button small', type: 'button', onclick: (e) => done({ ids: [r.id] }, e.currentTarget) }, 'Fait'))))),
      n > 1
        ? h('button', {
            class: 'button small',
            type: 'button',
            onclick: async (e) => {
              const button = e.currentTarget;
              if (await ask(`Marquer les ${n} dépôts comme faits ?`)) done({ all: true }, button);
            },
          }, 'Tout marquer comme fait')
        : null,
    ),
  );
}

const BATCH_TEXTS = {
  reserve: {
    title: (n) => `Annonces sur le forum : ${n} intégration${n > 1 ? 's' : ''} à annoncer`,
    intro: 'Le message « Je prends : » réserve les intégrations lancées.',
  },
  release: {
    title: (n) => `Sorties à annoncer sur le forum : ${n} intégration${n > 1 ? 's' : ''} publiée${n > 1 ? 's' : ''}`,
    intro: 'Le message de sortie donne la version et le lien de chaque intégration publiée.',
  },
};

/** One batch message ("Je prends :" or "sorties") for the community topic. */
function batchSection(kind, batch, info) {
  const chosen = new Set(batch.pending.map((p) => p.id));
  const text = h('textarea', { rows: Math.min(14, 4 + batch.pending.length), spellcheck: 'true' });
  text.value = batch.message;
  const result = h('div');
  const post = h(
    'button',
    {
      class: 'button button-primary',
      type: 'button',
      disabled: !info.connected,
      onclick: async (e) => {
        const count = chosen.size;
        if (!count) return;
        if (!(await ask(`Poster ce message public dans le sujet des intégrations du forum Gladys (${count} intégration${count > 1 ? 's' : ''}) ?`, { ok: 'Poster' }))) return;
        e.target.disabled = true;
        try {
          const done = await api('forum/batch', { method: 'POST', body: { kind, ids: [...chosen], raw: text.value } });
          if (done.simulated) {
            result.replaceChildren(h('p', { class: 'alert alert-warn' }, 'Mode simulation : rien n’a été posté.'));
            e.target.disabled = false;
          } else {
            showMine();
          }
        } catch (err) {
          result.replaceChildren(errorBox(err.message));
          e.target.disabled = false;
        }
      },
    },
    'Poster sur le forum',
  );
  const texts = BATCH_TEXTS[kind];
  return h(
    'section',
    { class: 'batch' },
    h('h2', {}, texts.title(batch.pending.length)),
    h(
      'p',
      { class: 'muted small' },
      `${texts.intro} On annonce par lot dans `,
      extLink(info.topicUrl, 'le sujet des intégrations candidates'),
      '. Relisez et modifiez le message avant de le poster.',
    ),
    h(
      'div',
      { class: 'options' },
      batch.pending.map((p) =>
        h(
          'label',
          { class: 'check-line' },
          h('input', {
            type: 'checkbox',
            checked: true,
            onchange: (e) => {
              if (e.target.checked) chosen.add(p.id);
              else chosen.delete(p.id);
            },
          }),
          ` ${p.displayName} `,
          h('span', { class: 'muted small' }, p.repo),
        ),
      ),
    ),
    text,
    info.connected
      ? null
      : h(
          'p',
          { class: 'alert alert-warn' },
          'Connectez d’abord votre compte du forum dans ',
          authDisabled() ? h('a', { href: '#/reglages' }, 'Réglages') : h('a', { href: '#/compte' }, 'Mon compte'),
          ' : le message est posté à votre nom.',
        ),
    result,
    h('div', { class: 'form-actions' }, post),
  );
}

async function renderForumBatch() {
  const host = document.getElementById('forum-batch');
  if (!host) return;
  let info;
  try {
    info = await api('forum/batch');
  } catch (err) {
    host.replaceChildren(errorBox(err.message));
    return;
  }
  host.replaceChildren(
    ...['reserve', 'release'].filter((kind) => info[kind].pending.length).map((kind) => batchSection(kind, info[kind], info)),
  );
  mine.todo.reserve = info.reserve.pending.length;
  mine.todo.release = info.release.pending.length;
  updateTodo();
}

/** « À faire » of « Mes intégrations »: one short line per thing to do, with its button. */
function updateTodo() {
  const box = document.getElementById('mine-todo');
  const rows = document.getElementById('todo-rows');
  if (!box || !rows) return;
  const { watch = 0, reserve = 0, release = 0, invites = 0 } = mine.todo;
  const list = mine.list;
  const missing = list.filter((i) => mine.features[i.id]?.missing?.length);
  const askable = missing.filter((i) => canAskFeatures(i) && !mine.features[i.id].request);
  const reaskable = missing.filter((i) => canAskFeatures(i) && mine.features[i.id].request);
  const finishable = list.filter(canFinish);
  const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;
  const button = (label, onclick, primary = false) => h('button', { class: `button small${primary ? ' button-primary' : ''}`, type: 'button', onclick }, label);
  const showPhase = (phase) => () => {
    mine.phase = phase;
    mine.page = 0;
    renderMineList();
    document.getElementById('mine-list')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  const toggle = (key) => (e) => {
    mine.todoOpen = mine.todoOpen === key ? null : key;
    document.getElementById('watch-reminders').hidden = mine.todoOpen !== 'watch';
    document.getElementById('forum-batch').hidden = mine.todoOpen !== 'forum';
    e.currentTarget.textContent = mine.todoOpen === key ? 'Masquer' : e.currentTarget.dataset.label;
  };
  const queue = (items, again) => async (e) => {
    const b = e.currentTarget;
    const n = items.length;
    const question = again
      ? `Redemander à Claude de compléter ${plural(n, 'intégration')} ? (seulement si Claude n’a rien fait ou s’est arrêté ; une à la fois par abonnement)`
      : `Demander à Claude de compléter ${plural(n, 'intégration')} ? (un message par dépôt, sur l’abonnement Claude de la personne qui l’a lancée ; une à la fois par abonnement)`;
    if (!(await ask(question))) return;
    b.disabled = true;
    try {
      const done = await api('features/queue', { method: 'POST', body: { ids: items.map((i) => i.id) } });
      notify(
        done.simulated
          ? 'Mode simulation : rien n’a été envoyé.'
          : `${done.sent} demande${done.sent > 1 ? 's' : ''} envoyée${done.sent > 1 ? 's' : ''} tout de suite, ${done.queued} en file d’attente : une à la fois par abonnement Claude.`,
        { tone: done.simulated ? 'warn' : 'ok' },
      );
    } catch (err) {
      notifyError(err.message);
    }
    await loadMineFeatures({ force: true });
  };
  const finishAll = async (e) => {
    const b = e.currentTarget;
    const n = finishable.length;
    if (!(await ask(`Pour ${plural(n, 'intégration')} : ouvrir la pull request de Claude, la fusionner quand la CI est verte, publier la nouvelle version ?${n > 1 ? ' (un seul message sur le forum pour tout le lot)' : ''}`))) return;
    await runBatch(b, n > 1 ? [{ id: '', displayName: 'Lot', batch: finishable }] : finishable, finishMany);
  };
  const detailButton = (key, label) => {
    const b = button(mine.todoOpen === key ? 'Masquer' : label, toggle(key));
    b.dataset.label = label;
    return b;
  };
  const line = (tone, strong, text, ...buttons) =>
    h('div', { class: 'todo-row' },
      h('span', { class: `todo-dot dot-${tone}`, 'aria-hidden': 'true' }),
      h('p', {}, h('strong', {}, strong), h('span', { class: 'muted' }, ` — ${text}`)),
      h('div', { class: 'row' }, buttons));
  const lines = [
    missing.length
      ? line('warn', `${plural(missing.length, 'intégration')} à compléter`, 'déclencheurs, actions, widgets ou langues DE/ES manquants',
          button('Voir la liste', showPhase('missing')),
          reaskable.length ? button(`Redemander (${reaskable.length})`, queue(reaskable, true)) : null,
          askable.length ? button(`Demander à Claude (${askable.length})`, queue(askable, false), true) : null)
      : null,
    finishable.length
      ? line('info', `${plural(finishable.length, 'mise à jour', 'mises à jour')} à publier`, 'Claude a fini : pull request, CI, fusion et publication',
          button('Voir la liste', showPhase('pending')), button(`Terminer (${finishable.length})`, finishAll, true))
      : null,
    invites
      ? line('info', `${plural(invites, 'invitation')} GitHub`, 'en attente : à accepter pour importer ces dépôts', button('Voir', () => showImport('invites'), true))
      : null,
    watch ? line('warn', plural(watch, 'dépôt'), 'alertes de sécurité à activer à la main sur GitHub', detailButton('watch', 'Ouvrir')) : null,
    reserve || release
      ? line('info', [reserve ? `${reserve} « Je prends »` : null, release ? plural(release, 'sortie') : null].filter(Boolean).join(' et '), 'à annoncer sur le forum', detailButton('forum', 'Relire et poster'))
      : null,
  ].filter(Boolean);
  rows.replaceChildren(...lines);
  box.hidden = !lines.length;
  const countEl = document.getElementById('todo-count');
  if (countEl) countEl.textContent = lines.length ? `· ${lines.length}` : '';
}

// --- settings ------------------------------------------------------------------------------

function secretField(label, name, isSet, hint, values) {
  const input = h('input', {
    type: 'password',
    autocomplete: 'off',
    placeholder: isSet ? 'Réglé : laissez vide pour le garder' : 'Non réglé',
    oninput: (e) => {
      values[name] = e.target.value;
    },
  });
  const clear = h(
    'button',
    {
      class: 'button small',
      type: 'button',
      disabled: !isSet,
      onclick: () => {
        values[name] = null;
        input.value = '';
        input.placeholder = 'Sera effacé à l’enregistrement';
      },
    },
    'Effacer',
  );
  return field(h('span', {}, `${label} `, h('span', { class: `badge ${isSet ? 'st-done' : ''}` }, isSet ? 'réglé' : 'non réglé')), h('span', { class: 'row' }, input, clear), { hint });
}

/** Réglages → Claude: the saved turns, model and effort written into claude.yml of the repositories already launched. */
function applyClaudeBox() {
  const result = h('div');
  return h('div', { class: 'field' },
    h('span', { class: 'field-label' }, 'Dépôts déjà lancés'),
    h('span', { class: 'muted small' }, 'Les réglages ci-dessus ne valent que pour les prochains dépôts. Ce bouton les écrit aussi dans le claude.yml de chaque dépôt déjà lancé (un commit par dépôt), et autorise les Actions à ouvrir les pull requests de Claude là où c’était bloqué. Enregistrez d’abord.'),
    h('div', {}, h('button', {
      class: 'button small',
      type: 'button',
      onclick: async (e) => {
        const button = e.currentTarget;
        if (!(await ask('Mettre à jour le nombre de tours, le modèle et l’effort de Claude dans tous les dépôts déjà lancés, et autoriser les Actions à ouvrir ses pull requests ?'))) return;
        button.disabled = true;
        result.replaceChildren(loading('Mise à jour des dépôts…'));
        try {
          const r = await api('settings/claude/apply', { method: 'POST' });
          const labels = { updated: 'mis à jour', unchanged: 'déjà à jour', skipped: 'ignoré', error: 'erreur' };
          result.replaceChildren(
            r.results.length
              ? h('ul', { class: 'list' }, r.results.map((x) =>
                  h('li', {},
                    h('span', { class: 'list-main' }, h('strong', {}, x.repo), h('span', { class: 'muted small' }, ` ${x.message}`)),
                    h('span', { class: `badge ${x.status === 'updated' || x.status === 'unchanged' ? 'st-done' : x.status === 'error' ? 'st-error' : ''}` }, labels[x.status] ?? x.status))))
              : h('p', { class: 'muted small' }, 'Aucun dépôt lancé avec Claude.'),
          );
        } catch (err) {
          result.replaceChildren(errorBox(err.message));
        }
        button.disabled = false;
      },
    }, 'Appliquer aux dépôts déjà lancés')),
    result,
  );
}

/** "Tester le jeton GitHub": each right probed without changing anything. */
function tokenCheckBox() {
  const result = h('div');
  const run = async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    result.replaceChildren(loading('Test du jeton…'));
    try {
      const r = await api('github/check', { method: 'POST', body: { target: 'shared' } });
      result.replaceChildren(
        r.login
          ? h(
              'p',
              { class: 'small' },
              `Compte du jeton : ${r.login} · type : ${r.tokenType}`,
              r.expiresAt ? ` · expire le ${formatDate(r.expiresAt)}` : ' · sans date d’expiration',
            )
          : '',
        h('div', { class: `alert ${r.ok ? 'alert-ok' : 'alert-warn'}` }, r.message),
        r.permissions?.length
          ? renderChecks(
              r.permissions.map((p) => ({
                ok: p.status === 'ok' ? true : p.status === 'missing' ? false : null,
                label: `${p.label}${p.level ? ` (${p.level === 'write' ? 'lecture et écriture' : 'lecture'})` : ''}`,
                message: p.note ?? `sert à ${p.use}`,
              })),
            )
          : '',
      );
    } catch (err) {
      result.replaceChildren(errorBox(err.message));
    }
    button.disabled = false;
  };
  return h(
    'section',
    { class: 'panel panel-wide' },
    h('h2', {}, 'Tester le jeton GitHub commun'),
    h('p', { class: 'muted small' }, 'Chaque droit est essayé sur un de vos dépôts avec une requête invalide : rien n’est modifié.'),
    h('button', { class: 'button', type: 'button', onclick: run }, 'Tester le jeton GitHub commun'),
    result,
  );
}

async function showSettings() {
  closeStream();
  setView(pageHead({ title: 'Réglages communs' }), loading());
  let settings;
  try {
    settings = await api('settings');
  } catch (err) {
    setView(pageHead({ title: 'Réglages communs' }), errorBox(err.message));
    return;
  }
  const s = state.status;
  const admin = isAdmin();
  const values = {};
  const text = (name, props = {}) =>
    h('input', {
      type: 'text',
      value: settings[name] ?? '',
      oninput: (e) => {
        values[name] = e.target.value;
      },
      ...props,
    });
  const choice = (name, options) =>
    h('select', {
      onchange: (e) => {
        values[name] = e.target.value;
      },
    }, options.map(([value, label]) => h('option', { value, selected: settings[name] === value }, label)));
  const message = h('div');

  // Save bar along the bottom of the screen: says whether something changed.
  const saveText = h('span', { class: 'save-bar-text muted small' }, 'Aucune modification');
  const saveButton = h('button', { class: 'button button-primary', type: 'submit', disabled: true }, 'Enregistrer');
  const saveBar = h('div', { class: 'save-bar' }, saveText, saveButton);
  const changed = () => {
    const n = Object.keys(values).length;
    saveText.textContent = n ? `${n} réglage${n > 1 ? 's' : ''} modifié${n > 1 ? 's' : ''} : pensez à enregistrer` : 'Aucune modification';
    saveBar.classList.toggle('is-dirty', n > 0);
    saveButton.disabled = !n;
  };

  const onSubmit = async (e) => {
    e.preventDefault();
    message.replaceChildren();
    saveButton.disabled = true;
    try {
      await api('settings', { method: 'PUT', body: values });
      state.status = await api('status');
      state.dashboard = null;
      notify('Réglages enregistrés.', { tone: 'ok' });
      showSettings();
    } catch (err) {
      message.replaceChildren(errorBox(err.message));
      saveButton.disabled = false;
    }
  };
  const sections = [
    ['reglages-jetons', 'Jetons communs'],
    ['reglages-depots', 'Nouveaux dépôts'],
    ['reglages-claude', 'Claude'],
    ['reglages-auto', 'Automatisation'],
    ['reglages-forum', 'Forum'],
    ['reglages-alertes', 'Alertes'],
  ];
  // The two other GitHub quotas the app uses (files read together, search).
  const otherQuota = (label, q) =>
    q
      ? {
          label,
          value: `${q.remaining}${q.limit ? ` / ${q.limit}` : ''}${q.resetAt ? ` · remis à zéro à ${fmtTime(new Date(q.resetAt).toISOString())}` : ''}`,
          tone: q.limit && q.remaining < q.limit / 10 ? 'warn' : 'ok',
        }
      : null;
  const alertResult = h('div');
  const testAlert = async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    alertResult.replaceChildren(loading('Envoi…'));
    try {
      await api('alerts/test', { method: 'POST' });
      alertResult.replaceChildren(h('div', { class: 'alert alert-ok' }, 'Alerte d’essai envoyée : vérifiez qu’elle est bien arrivée.'));
    } catch (err) {
      alertResult.replaceChildren(errorBox(err.message));
    }
    button.disabled = false;
  };
  const summary = h(
    'nav',
    { class: 'section-nav', 'aria-label': 'Sections des réglages' },
    sections.map(([id, label]) =>
      h('a', { href: `#/reglages`, onclick: (e) => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }, label)),
  );

  setView(
    pageHead({
      title: 'Réglages communs',
      intro: [
        'Valables pour toute l’appli et tous les comptes. Seuls les administrateurs les modifient.',
        authDisabled()
          ? null
          : [
              ' Vos réglages à vous (mot de passe, double authentification, jeton Claude, compte du forum) sont dans ',
              h('a', { href: '#/compte' }, 'Mon compte'),
              '.',
            ],
      ],
    }),
    statTiles([
      { label: 'Jeton GitHub commun', value: settings.githubTokenSet ? 'Réglé' : 'Non réglé', tone: settings.githubTokenSet ? 'ok' : undefined },
      { label: 'Jeton Claude commun', value: settings.claudeTokenSet ? 'Réglé' : 'Non réglé', tone: settings.claudeTokenSet ? 'ok' : undefined },
      { label: 'Mode simulation', value: s.dryRun ? 'Oui (DRY_RUN)' : 'Non', tone: s.dryRun ? 'warn' : undefined },
      s.githubQuota
        ? {
            label: 'Appels GitHub restants',
            value: `${s.githubQuota.remaining}${s.githubQuota.limit ? ` / ${s.githubQuota.limit}` : ''}${s.githubQuota.resetAt ? ` · remis à zéro à ${fmtTime(new Date(s.githubQuota.resetAt).toISOString())}` : ''}`,
            tone: s.githubQuota.remaining < 500 ? 'warn' : 'ok',
          }
        : null,
      s.githubCalls?.length
        ? {
            label: 'Appels GitHub (dernière heure)',
            // count: counted in the 5 000; free: unchanged answers (304), not counted.
            value: s.githubCalls.map((c) => `${c.source} : ${c.count}${c.free ? ` (+${c.free} gratuits)` : ''}`).join(' · '),
          }
        : null,
      otherQuota('Quota GraphQL restant (lectures groupées)', s.githubQuotas?.graphql),
      otherQuota('Quota de recherche restant (par minute)', s.githubQuotas?.search),
      s.backup
        ? {
            label: 'Sauvegarde automatique',
            value: !s.backup.keep
              ? 'Désactivée (BACKUP_KEEP=0)'
              : s.backup.error
                ? `En échec : ${s.backup.error}`
                : `${s.backup.lastAt ? `Dernière : ${formatDate(s.backup.lastAt)}` : 'Pas encore faite'} · ${s.backup.keep} gardées`,
            tone: s.backup.error ? 'warn' : s.backup.keep && s.backup.lastAt ? 'ok' : undefined,
          }
        : null,
      { label: 'Cache des sources', value: `${s.cacheMinutes} min` },
      { label: 'Version', value: s.version },
    ]),
    summary,
    tokenCheckBox(),
    admin ? null : h('div', { class: 'alert alert-info' }, 'Lecture seule : seuls les administrateurs modifient les réglages et les jetons.'),
    h(
      'form',
      { class: 'launch-form settings-form', onsubmit: onSubmit, oninput: changed, onchange: changed, onclick: () => setTimeout(changed), inert: !admin },
      // Shared tokens apart: the settings below them count for every launch, whatever the token.
      h(
        'fieldset',
        { id: 'reglages-jetons' },
        h('legend', {}, 'Jetons communs'),
        h('p', { class: 'muted small' },
          authDisabled()
            ? 'Les jetons utilisés par l’appli.'
            : 'Seulement pour les personnes qui n’ont pas mis leurs jetons dans « Mon compte ». De préférence, chacun met les siens : ses lancements utilisent alors son compte GitHub et son abonnement Claude.'),
        h('h3', { class: 'settings-sub' }, 'GitHub'),
        secretField(
          'Jeton GitHub commun',
          'githubToken',
          settings.githubTokenSet,
          `github_pat_… (fine-grained) ou ghp_… (classique : nécessaire pour accepter les invitations et voir les dépôts en collaboration). Les droits sont listés dans le README. Jamais réaffiché.${settings.githubTokenHint ? ` Enregistré : ${settings.githubTokenHint}.` : ''}`,
          values,
        ),
        field('Compte ou organisation cible (commun)', text('owner', { placeholder: 'ex. mon-compte' }), {
          hint: 'Vide = le compte du jeton GitHub utilisé.',
        }),
        h('h3', { class: 'settings-sub' }, 'Claude (abonnement Pro, Max, Team ou Enterprise)'),
        secretField(
          'Jeton Claude commun',
          'claudeToken',
          settings.claudeTokenSet,
          `Facultatif. Utilisé pour les personnes sans jeton personnel : il consomme l’abonnement de celui qui l’a créé (« claude setup-token », la ligne qui commence par sk-ant-oat01-). Jamais réaffiché.${settings.claudeTokenHint ? ` Enregistré : ${settings.claudeTokenHint}.` : ''}`,
          values,
        ),
        settings.claudeTokenBadFormat
          ? h('div', { class: 'alert alert-error' }, `Le jeton commun enregistré (${settings.claudeTokenHint}) n’a pas le format d’un jeton Claude (sk-ant-oat01-…) : remplacez-le.`)
          : null,
        admin && settings.claudeTokenSet ? claudeTester({ target: 'shared' }) : null,
        admin ? claudeGenerator({ target: 'shared', onDone: () => showSettings() }) : null,
      ),
      h(
        'fieldset',
        { id: 'reglages-depots' },
        h('legend', {}, 'Nouveaux dépôts'),
        h('p', { class: 'muted small' }, 'Pour tous les lancements, quel que soit le jeton GitHub utilisé.'),
        field('Dépôt de référence (CI et options du dépôt)', text('referenceRepo', { placeholder: 'ex. mon-compte/gladys-mon-integration', spellcheck: 'false' }), {
          hint: 'Facultatif. Vide = CI du modèle et config/repo-settings.json. Sinon, chaque nouveau dépôt reprend de ce dépôt : workflows (.github/workflows), Dependabot, options de fusion, sécurité, permissions des Actions et étiquettes. Le jeton GitHub doit pouvoir le lire. Modifiable à chaque lancement.',
        }),
        field('Topics en plus', text('extraTopics', { placeholder: 'ex. domotique, zigbee' }), {
          hint: 'Ajoutés aux dépôts, en plus de gladys-assistant-integration.',
        }),
        field('Collaborateurs invités sur chaque nouveau dépôt', text('collaborators', { placeholder: 'ex. guim31, cicoub13', spellcheck: 'false' }), {
          hint: 'Comptes GitHub, séparés par des virgules. Chacun reçoit une invitation à accepter (par e-mail ou sur GitHub). Vide = personne.',
        }),
        field('Droit des collaborateurs', choice('collaboratorPermission', [
          ['pull', 'Lecture'],
          ['triage', 'Tri (issues et pull requests)'],
          ['push', 'Écriture (recommandé)'],
          ['maintain', 'Maintenance'],
          ['admin', 'Administration'],
        ]), {
          hint: 'Ne compte que pour un dépôt d’organisation : sur un compte personnel, GitHub donne toujours le droit d’écriture.',
        }),
        field('Suivi des nouveaux dépôts (Watch)', choice('watch', [
          ['custom', 'Issues et pull requests (proche de « Personnalisé »)'],
          ['all', 'Toute l’activité'],
          ['participating', 'Participation et @mentions seulement'],
          ['ignore', 'Ignorer'],
        ]), {
          hint: 'Ne s’applique qu’avec un jeton classique (ghp_…) : avec un jeton fine-grained (github_pat_…), GitHub ne permet pas de régler le suivi, il se fait à la main (rappel dans « Mes intégrations »). Le choix « Personnalisé » de GitHub n’existe pas dans son API ; « Issues et pull requests » s’en approche : dépôt en « participation seulement » et abonnement à chaque nouvelle issue et pull request (vérifié toutes les 30 minutes).',
        }),
      ),
      h(
        'fieldset',
        { id: 'reglages-claude' },
        h('legend', {}, 'Claude'),
        h('p', { class: 'muted small' }, 'Pour toutes les intégrations, quel que soit le jeton Claude utilisé (le vôtre ou le commun).'),
        field(
          'Nombre de tours maximum par exécution',
          h('input', {
            type: 'number',
            min: 1,
            max: 200,
            value: settings.claudeMaxTurns ?? '',
            placeholder: '100',
            oninput: (e) => {
              values.claudeMaxTurns = e.target.value;
            },
          }),
          { hint: 'Pour ménager les limites de l’abonnement.' },
        ),
        field('Modèle de Claude', choice('claudeModel', [
          ['', 'Par défaut de l’abonnement'],
          ['fable', 'Fable (le plus puissant)'],
          ['opus', 'Opus'],
          ['sonnet', 'Sonnet (bon équilibre)'],
          ['haiku', 'Haiku (le plus léger, économise l’abonnement)'],
        ]), {
          hint: 'Pour les dépôts lancés à partir de maintenant (inscrit dans leur workflow claude.yml). Un modèle que l’abonnement ne propose pas fait échouer Claude : « Tester le jeton Claude » utilise ce modèle et le signale.',
        }),
        field('Effort de Claude', choice('claudeEffort', [
          ['', 'Par défaut'],
          ['low', 'Faible (rapide, économe)'],
          ['medium', 'Moyen'],
          ['high', 'Élevé'],
          ['xhigh', 'Très élevé'],
          ['max', 'Maximum (lent, consomme beaucoup)'],
        ]), {
          hint: 'Plus l’effort est élevé, plus Claude réfléchit avant d’agir, et plus il consomme les limites de l’abonnement.',
        }),
        admin ? applyClaudeBox() : null,
      ),
      h('fieldset', { id: 'reglages-auto' }, h('legend', {}, 'Automatisation'),
        field('Fin du développement', choice('autoPublish', [
          ['merge', 'Tout automatique : fusion des pull requests à CI verte, puis publication'],
          ['publish', 'Publication automatique dès que vous fusionnez la pull request'],
          ['off', 'Manuelle (bouton « Publier »)'],
        ]), {
          hint: 'Vérifié toutes les 5 minutes. Tout automatique : quand Claude a fini, l’appli ouvre sa pull request et lance la CI ; si la CI échoue, elle demande à Claude de corriger (3 fois au plus) ; si elle est verte, elle fusionne, puis publie (contrôle du store, release, topic, store) et annonce la sortie. Les pull requests de Dependabot à CI verte sont aussi fusionnées.',
        }),
      ),
      h('fieldset', { id: 'reglages-forum' }, h('legend', {}, 'Forum Gladys'),
        field('Annonces sur le forum', choice('forumAnnounce', [
          ['auto', 'Automatiques'],
          ['manual', 'Manuelles (depuis « Mes intégrations »)'],
        ]), {
          hint: 'Automatiques : le message « Je prends : » (avec la liste) est posté avant les lancements, une fois les noms vérifiés ; le message « … sont sorties » est posté à la fin des publications (pour un lot : quand toutes ses intégrations sont publiées). Il faut que la personne qui lance ait connecté son compte du forum ; sinon, les messages attendent dans « Mes intégrations ».',
        }),
        field('Sujet des intégrations (lien)', text('forumTopic', { placeholder: s.forumTopicUrl, spellcheck: 'false' }), {
          hint: h('span', {},
            'Le sujet où sont listées les idées et où chacun écrit « Je prends … ». Il est lu pour savoir si une intégration est déjà prise, et l’appli y poste ses annonces. Vide = valeur par défaut. Actuel : ',
            h('a', { href: s.forumTopicUrl, target: '_blank', rel: 'noopener noreferrer' }, s.forumTopicUrl), '.'),
        }),
        // Accounts turned off (NO_PASSWORD): no « Mon compte », the forum account is here.
        authDisabled() ? forumAccount({ showTopic: false, onChange: async () => { state.status = await api('status'); } }) : null,
      ),
      h('fieldset', { id: 'reglages-alertes' }, h('legend', {}, 'Alertes'),
        h('p', { class: 'muted small' },
          'Un message est envoyé hors de l’appli quand quelque chose demande votre attention : Claude arrêté sur une erreur ou sur la limite de l’abonnement, CI encore en échec après 3 demandes de correction, publication en échec, quota GitHub presque épuisé, sauvegarde en échec. La même alerte part une fois par jour au plus.'),
        secretField(
          'Adresse des alertes',
          'alertUrl',
          settings.alertUrlSet,
          `ntfy : l’adresse du sujet (ex. https://ntfy.sh/mon-sujet). Webhook : son adresse complète. Jamais réaffichée${settings.alertUrlHint ? ` (réglée : ${settings.alertUrlHint})` : ''}. Vide = pas d’alerte.`,
          values,
        ),
        field('Format', choice('alertFormat', [
          ['ntfy', 'ntfy'],
          ['json', 'Webhook JSON (Slack, Mattermost, Discord, autre)'],
        ]), {
          hint: 'Webhook JSON : une requête POST avec les champs title, message, link, et text / content (le message entier).',
        }),
        secretField(
          'Jeton des alertes',
          'alertToken',
          settings.alertTokenSet,
          'Facultatif : envoyé dans l’en-tête « Authorization: Bearer … » (sujet ntfy protégé, webhook avec jeton).',
          values,
        ),
        admin
          ? h('div', {},
              h('button', { class: 'button', type: 'button', disabled: !settings.alertUrlSet, onclick: testAlert }, 'Envoyer une alerte d’essai'),
              settings.alertUrlSet ? null : h('span', { class: 'muted small' }, ' Enregistrez d’abord l’adresse.'),
              alertResult)
          : null,
      ),
      message,
      saveBar,
    ),
  );
}

// --- router --------------------------------------------------------------------

function route() {
  if (!currentUser()) return undefined;
  const hash = location.hash.replace(/^#\/?/, '');
  const [page, ...rest] = hash.split('/');
  const nav = {
    '': 'dashboard',
    lancer: 'dashboard',
    'mes-integrations': 'mine',
    issues: 'threads',
    suivi: 'mine',
    lot: 'mine',
    reglages: 'settings',
    compte: 'account',
    utilisateurs: 'users',
  }[page];
  document.querySelectorAll('[data-nav]').forEach((a) => {
    a.toggleAttribute('aria-current', a.dataset.nav === nav);
  });
  // Phones: the tabs are at the bottom, the top bar says which page this is.
  const pageName = document.getElementById('page-name');
  if (pageName) {
    pageName.textContent = { account: 'Mon compte' }[nav]
      ?? document.querySelector(`[data-nav="${nav}"] .nav-label`)?.textContent ?? '';
  }
  // Phones: the tabs scroll sideways; keep the current one in view.
  const current = document.querySelector('.nav [aria-current]');
  const bar = current?.parentElement;
  if (bar && bar.scrollWidth > bar.clientWidth) {
    bar.scrollLeft = current.offsetLeft - (bar.clientWidth - current.offsetWidth) / 2;
  }
  if (page !== 'suivi') closeStream();
  if (page === 'lancer') return showLaunch(decodeURIComponent(rest.join('/')));
  if (page === 'suivi') return showFollow(decodeURIComponent(rest[0] ?? ''), rest[1]);
  if (page === 'mes-integrations') return showMine();
  if (page === 'issues') return showThreads();
  if (page === 'lot') return showBatch(decodeURIComponent(rest[0] ?? ''));
  if (page === 'reglages') return showSettings();
  if (page === 'compte') return showAccount();
  if (page === 'utilisateurs') return showUsers();
  return showDashboard();
}

let routing = false;

/** Called once the user is logged in (and again after each new login). */
async function onLoggedIn() {
  try {
    state.status = await api('status');
    state.dashboard = null;
    document.getElementById('mode').hidden = !state.status.dryRun;
    document.body.classList.toggle('dry-run', Boolean(state.status.dryRun));
  } catch (err) {
    setView(errorBox(err.message));
    return;
  }
  if (!routing) {
    window.addEventListener('hashchange', route);
    routing = true;
  }
  route();
  if (state.status.githubTokenSet) loadThreads().catch(() => {}); // the counter of the menu
}

authStart(onLoggedIn);
