// -----------------------------------------------------------------------------
// Dashboard: the ideas of the tracker in columns, the batch bar.
// -----------------------------------------------------------------------------

import { api, ask, errorBox, extLink, formatDate, h, navId, notify, notifyError, pageHead, setView } from '../ui.js';
import { BATCH_MAX, categoryLabel, defaultRepoName, normalize, state, writePref } from './shared.js';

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
      // Possible duplicates of an integration already made: last.
      Number(Boolean(a.similar)) - Number(Boolean(b.similar)) ||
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
      item.similar
        ? h('span', { class: 'badge badge-warn', title: `Même marque que « ${item.similar.name} » (${item.similar.status})` }, 'Doublon possible')
        : null,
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
      `${s.claudeTokenSet ? `, et Claude se met au travail (votre abonnement Claude)` : ''}.\n\nTout est rempli depuis le tracker ; Claude rédige ensuite les descriptions.`;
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
        const button = e.currentTarget;
        const nav = navId();
        button.disabled = true;
        button.textContent = 'Actualisation…';
        try {
          state.dashboard = await api('refresh', { method: 'POST' });
          if (nav === navId()) renderDashboard();
        } catch (err) {
          // The tracker read last time stays on screen.
          notifyError(`Actualisation impossible : ${err.message}`);
          button.disabled = false;
          button.textContent = 'Actualiser';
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
      intro: 'Choisissez une idée « Libre » et lancez-la. Les idées d’intégrations externes pour Gladys sont classées par état. Une idée absente du tracker : « Nouvelle intégration ».',
      // An idea of your own, not in the tracker: the same form, empty.
      actions: [
        h('a', { class: 'button', href: '#/lancer/', title: 'Lancer une intégration qui n’est pas dans le tracker : vous remplissez le nom, les descriptions et le cahier des charges' }, 'Nouvelle intégration'),
      ],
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

/**
 * The checks of a batch, when one idea or more has something to read: each idea with its
 * box (checked only when nothing was found; never when its name is taken), what was found,
 * and the links. Resolves with the keys to launch, or null.
 */
function chooseBatch(results) {
  return new Promise((resolve) => {
    const chosen = new Set(results.filter((r) => !r.conflicts.length && !r.warnings.length).map((r) => r.key));
    const go = h('button', { class: 'button button-primary', value: 'ok' });
    const count = () => {
      go.textContent = `Lancer la sélection (${chosen.size})`;
      go.disabled = chosen.size < 2;
    };
    const finding = (f, tone) => h('li', { class: `small batch-check-${tone}` }, f.text, f.link ? [' ', extLink(f.link, 'voir')] : null);
    const dialog = h('dialog', { class: 'dialog batch-check' },
      h('form', { method: 'dialog' },
        h('h2', { class: 'dialog-title' }, 'Avant de lancer le lot'),
        h('p', { class: 'muted small' },
          'Ces idées ont quelque chose à vérifier : une intégration proche (même marque ou même sigle), un message du forum, ou un nom déjà pris. ',
          'Elles sont décochées : cochez celles à lancer quand même.'),
        h('ul', { class: 'batch-check-list' }, results.map((r) => {
          const box = h('input', {
            type: 'checkbox',
            checked: chosen.has(r.key),
            disabled: r.conflicts.length > 0,
            onchange: (e) => {
              if (e.target.checked) chosen.add(r.key);
              else chosen.delete(r.key);
              count();
            },
          });
          return h('li', {},
            h('label', { class: 'check-line' }, box, ' ', h('strong', {}, r.name),
              r.conflicts.length ? h('span', { class: 'badge st st-error' }, 'Nom déjà pris') : r.warnings.length ? h('span', { class: 'badge st st-warning' }, 'À vérifier') : h('span', { class: 'badge st st-done' }, 'Libre')),
            r.conflicts.length || r.warnings.length
              ? h('ul', { class: 'batch-check-findings' }, r.conflicts.map((f) => finding(f, 'ko')), r.warnings.map((f) => finding(f, 'warn')))
              : null);
        })),
        h('div', { class: 'dialog-actions' }, h('button', { class: 'button', value: 'cancel' }, 'Annuler'), go)));
    count();
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok' ? [...chosen] : null);
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
  });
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
  // « Démarrer à »: empty = now. The time of this device, sent as a date the server understands.
  const pad = (n) => String(n).padStart(2, '0');
  const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const startAt = h('input', {
    type: 'datetime-local',
    'aria-label': 'Démarrer le lot à (vide : tout de suite)',
    value: state.batchStartAt ?? '',
    min: local(new Date()),
    max: local(new Date(Date.now() + 7 * 24 * 3600_000)),
    oninput: (e) => { state.batchStartAt = e.target.value; },
  });
  const planned = () => {
    const at = startAt.value ? new Date(startAt.value) : null;
    return at && Number.isFinite(at.getTime()) && at.getTime() > Date.now() + 30_000 ? at : null;
  };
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
          `${claude.checked ? `\n\nClaude travaillera sur les ${n} dépôts en même temps : cela consomme vite les limites de l’abonnement.` : ''}` +
          `${planned() ? `\n\nLes lancements démarreront le ${formatDate(planned().toISOString())} : d’ici là, rien n’est créé sur GitHub (le lot se lance ou s’annule depuis sa page).` : ''}`;
      const launchButton = e.currentTarget;
      // Each idea checked first (names, close integrations, forum): only when something is
      // found, a list to choose from; else the usual question.
      let keys = [...state.selection.keys()];
      launchButton.disabled = true;
      const label = launchButton.textContent;
      launchButton.textContent = 'Vérification des noms…';
      let checks = [];
      try {
        checks = await api('batches/check', { method: 'POST', body: { ideaKeys: keys } });
      } catch (err) {
        notifyError(`Vérification impossible : ${err.message}`);
      } finally {
        launchButton.disabled = false;
        launchButton.textContent = label;
      }
      if (checks.some((r) => r.conflicts.length || r.warnings.length)) {
        keys = await chooseBatch(checks);
        if (!keys) return;
      } else if (!(await ask(message, { ok: planned() ? `Programmer les ${n}` : `Lancer les ${n}` }))) {
        return;
      }
      launchButton.disabled = true;
      try {
        const batch = await api('batches', {
          method: 'POST',
          body: { ideaKeys: keys, simulate: simulated, announce: announce.checked, claude: claude.checked, ...(planned() ? { startAt: planned().toISOString() } : {}) },
        });
        state.batchStartAt = '';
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
      h('label', { class: 'check-line small batch-start', title: 'Vide : tout de suite. Pratique pour la nuit, ou juste après la remise à zéro de l’abonnement Claude. 7 jours à l’avance au plus.' }, 'Démarrer à ', startAt),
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

export async function showDashboard() {
  const nav = navId();
  if (!state.dashboard) {
    setView(h('p', { class: 'muted' }, 'Lecture du tracker…'));
    let data;
    try {
      data = await api('dashboard');
    } catch (err) {
      if (nav !== navId()) return;
      setView(
        errorBox(err.message),
        h('button', { class: 'button', type: 'button', onclick: showDashboard }, 'Réessayer'),
      );
      return;
    }
    if (nav !== navId()) return; // another page opened meanwhile
    state.dashboard = data;
  }
  renderDashboard();
}
