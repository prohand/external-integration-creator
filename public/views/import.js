// -----------------------------------------------------------------------------
// « Mes intégrations »: the import panel (repositories, invitations).
// -----------------------------------------------------------------------------

import { api, emptyState, errorBox, extLink, formatDate, h, icon, loading, navId, notify, notifyError } from '../ui.js';
import { fmtTime, normalize } from './shared.js';
import { mine } from './mine-list.js';
import { loadInvitations, showMine } from './mine.js';

const IMPORT_TABS = {
  owner: { label: 'Mon compte', path: 'import/candidates' },
  shared: { label: 'Avec mes droits', path: 'import/candidates?scope=shared' },
  invites: { label: 'Invitations', path: 'import/invitations' },
};

/** Closes the panel. `focusBack`: closed by the user, the focus goes back to « Importer ». */
export function closeImport({ focusBack = false } = {}) {
  const drawer = document.getElementById('import-drawer');
  drawer?.remove();
  const trigger = document.getElementById('import-button');
  trigger?.setAttribute('aria-expanded', 'false');
  document.removeEventListener('keydown', importKeys);
  if (drawer && focusBack) trigger?.focus();
}

const closeByUser = () => closeImport({ focusBack: true });

/** Modal panel: Escape closes it, Tab stays inside it. */
function importKeys(e) {
  if (e.key === 'Escape') {
    if (document.querySelector('dialog[open]')) return; // a confirmation over the panel: closed first
    closeByUser();
    return;
  }
  if (e.key !== 'Tab') return;
  const panel = document.querySelector('#import-drawer .drawer');
  if (!panel) return;
  const items = [...panel.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.disabled && el.getClientRects().length);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (!panel.contains(document.activeElement)) {
    e.preventDefault();
    first.focus();
  } else if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

window.addEventListener('hashchange', () => closeImport());

/**
 * « Importer des dépôts existants », in a panel on the right over the page:
 * the target account, other accounts where I can push, and the invitations
 * to collaborate waiting on GitHub.
 */
export function showImport(tab) {
  if (document.getElementById('import-drawer')) {
    if (typeof tab !== 'string') return closeByUser();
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
    h('div', { class: 'drawer-backdrop', onclick: closeByUser }),
    h(
      'aside',
      { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'import-title' },
      h(
        'div',
        { class: 'drawer-head' },
        h('div', { class: 'import-head' },
          h('h2', { id: 'import-title' }, 'Importer des dépôts'),
          h('button', { class: 'button small icon-button', type: 'button', 'aria-label': 'Fermer', onclick: closeByUser }, icon('close'))),
        h('p', { class: 'muted small' }, 'Intégrations Gladys pas encore suivies ici. Après l’import : Demander à Claude, Terminer, publication et forum.'),
        h('div', { class: 'import-tabs', role: 'tablist' }, tabButtons),
      ),
      body,
    ),
  );
  document.body.append(drawer);
  document.addEventListener('keydown', importKeys);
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
      refreshLabel();
    },
  });
  const secret = h('input', { type: 'checkbox' });
  const go = h('button', { class: 'button button-primary', type: 'button' }, icon('download'), h('span', {}, ''));
  const goText = go.lastChild;
  const counter = h('span', { class: 'muted small' });
  const shown = (b) => !b.input.closest('li')?.hidden;
  const refreshLabel = () => {
    const n = boxes.filter((b) => b.input.checked).length;
    // Checked rows hidden by the filter are imported too: said, never a surprise.
    const hiddenChecked = boxes.filter((b) => b.input.checked && !shown(b)).length;
    goText.textContent = n ? `Importer ${n > 1 ? `les ${n} dépôts` : 'le dépôt'}` : 'Rien de coché';
    counter.textContent = `${n} / ${boxes.length} coché${n > 1 ? 's' : ''}${hiddenChecked ? ` (dont ${hiddenChecked} masqué${hiddenChecked > 1 ? 's' : ''} par le filtre)` : ''}`;
    go.disabled = !n;
  };
  // « Tout cocher » / « Tout décocher »: the rows shown by the filter only.
  const checkAll = (value) => () => {
    for (const b of boxes) if (shown(b)) b.input.checked = value;
    refreshLabel();
  };
  for (const b of boxes) b.input.addEventListener('change', refreshLabel);
  go.addEventListener('click', async () => {
    const nav = navId();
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
    // Another page opened during the import (the panel closed with it): the result is in the notice only.
    if (nav !== navId()) return;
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
