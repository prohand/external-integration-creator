// -----------------------------------------------------------------------------
// « Mes intégrations »: branches left open on the repositories (a line of
// « À faire » and its detail), with « Ouvrir la PR » and « Supprimer ».
// -----------------------------------------------------------------------------

import { api, ask, extLink, formatDate, h, notify, notifyError } from '../ui.js';
import { mine } from './mine-list.js';
import { updateTodo } from './mine.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;

/** Branches of the repositories (read with GraphQL by the server, kept 30 minutes). */
export async function loadBranches({ force = false } = {}) {
  if (!mine.list.some((i) => !i.simulate && i.repoCreated)) return;
  try {
    mine.branches = await api(`branches${force ? '?force=1' : ''}`);
  } catch {
    mine.branches = {}; // GitHub out of reach: no line, the rest of the page works
  }
  updateTodo();
}

/** Branches to sort out among `list` (the integrations shown): all but those with an open pull request. */
export function branchesToSort(list) {
  return list.flatMap((integ) => (mine.branches?.[integ.id]?.branches ?? []).filter((b) => b.state !== 'open').map((b) => ({ integ, b })));
}

/** « 3 sans pull request · 5 déjà fusionnées · 2 vides » */
export function branchesSummary(items) {
  const n = (states) => items.filter(({ b }) => states.includes(b.state)).length;
  const alone = n(['alone', 'closed']);
  const merged = n(['merged']);
  const empty = n(['empty']);
  return [
    alone ? `${alone} avec du travail sans pull request` : null,
    merged ? `${merged} déjà fusionnée${merged > 1 ? 's' : ''}` : null,
    empty ? `${empty} sans rien de plus que la branche principale` : null,
  ].filter(Boolean).join(' · ');
}

function stateText(b, base) {
  const commits = b.ahead == null ? '' : plural(b.ahead, 'commit');
  switch (b.state) {
    case 'open':
      return h('span', {}, extLink(b.pr.url, `PR #${b.pr.number}`), ' ouverte');
    case 'merged':
      return h('span', {}, 'Déjà fusionnée (', extLink(b.pr.url, `PR #${b.pr.number}`), ')');
    case 'empty':
      return `Rien de plus que ${base}`;
    case 'closed':
      return h('span', {}, extLink(b.pr.url, `PR #${b.pr.number}`), ` fermée sans fusion${commits ? ` · ${commits}` : ''}`);
    default:
      return commits ? `${commits} sans pull request` : 'Sans pull request';
  }
}

async function act(integ, b, kind, button) {
  const base = mine.branches[integ.id]?.base ?? 'main';
  const full = `${integ.owner}/${integ.repoName}`;
  let question;
  if (kind === 'pr') {
    question = `Ouvrir une pull request de « ${b.name} » vers ${base} sur ${full} ?`;
  } else {
    const lost = ['alone', 'closed'].includes(b.state)
      ? `\n\nSon travail (${b.ahead == null ? 'des commits' : plural(b.ahead, 'commit')}) n’est sur aucune autre branche : plus aucune branche ne le montrera.`
      : '';
    question = `Supprimer la branche « ${b.name} » de ${full} ?${lost}`;
  }
  if (!(await ask(question, kind === 'pr' ? { ok: 'Ouvrir la PR' } : { ok: 'Supprimer', danger: true }))) return;
  button.disabled = true;
  try {
    const done = await api(`launches/${integ.id}/branches/${kind === 'pr' ? 'pr' : 'delete'}`, { method: 'POST', body: { branch: b.name } });
    if (done.simulated) notify('Mode simulation : rien n’a été changé sur GitHub.', { tone: 'warn' });
    else if (kind === 'pr') notify(`Pull request #${done.number} ouverte.`, { title: integ.displayName, tone: 'ok' });
    else notify(done.alreadyGone ? `${b.name} était déjà supprimée.` : `Branche ${b.name} supprimée.`, { title: integ.displayName, tone: 'ok' });
  } catch (err) {
    notifyError(err.message);
    button.disabled = false;
    return;
  }
  await loadBranches();
}

// --- several at once ---------------------------------------------------------------------

const SAFE = ['merged', 'empty'];
const CHUNK = 25; // branches per call (the server takes 25 at most)
const keyOf = (integ, b) => `${integ.id}|${b.name}`;

/** Branches that can go without losing anything (already merged, or nothing more than the main branch). */
export function safeBranches(items) {
  return items.filter(({ b }) => SAFE.includes(b.state));
}

/**
 * Deletes `items` ([{ integ, b }]) a few at a time, the progress on `button`. With
 * `safeOnly`, the server keeps a branch that got work since it was read.
 */
export async function deleteBranches(items, { safeOnly = false, button } = {}) {
  if (!items.length) return;
  const work = items.filter(({ b }) => !SAFE.includes(b.state));
  const repos = new Set(items.map(({ integ }) => integ.id)).size;
  const question = [
    `Supprimer ${plural(items.length, 'branche')} sur ${plural(repos, 'dépôt')} ?`,
    work.length
      ? `Dont ${plural(work.length, 'branche')} avec du travail sans pull request : ce travail ne sera plus sur aucune branche.`
      : 'Toutes déjà fusionnées ou sans rien de plus que la branche principale : rien n’est perdu.',
    'Chaque branche est relue juste avant : une branche dont la pull request est ouverte n’est jamais supprimée.',
  ].join('\n');
  if (!(await ask(question, { ok: `Supprimer (${items.length})`, danger: true }))) return;
  const label = button?.textContent;
  if (button) button.disabled = true;
  const results = [];
  let stopped = null;
  try {
    for (let at = 0; at < items.length && !stopped; at += CHUNK) {
      if (button) button.textContent = `Suppression… ${at} / ${items.length}`;
      const chunk = items.slice(at, at + CHUNK);
      const done = await api('branches/delete', { method: 'POST', body: { safeOnly, items: chunk.map(({ integ, b }) => ({ id: integ.id, branch: b.name })) } });
      if (done.simulated) {
        notify('Mode simulation : rien n’a été supprimé.', { tone: 'warn' });
        return;
      }
      results.push(...done.results);
      stopped = done.stopped;
    }
  } catch (err) {
    notifyError(err.message);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }
  if (results.length) {
    const deleted = results.filter((r) => r.outcome === 'deleted' || r.outcome === 'gone');
    const kept = results.filter((r) => !['deleted', 'gone'].includes(r.outcome));
    for (const r of deleted) mine.branchSel.delete(`${r.id}|${r.branch}`);
    const lines = kept.slice(0, 8).map((r) => `✗ ${r.repo} · ${r.branch} : ${r.message ?? r.outcome}`);
    if (kept.length > 8) lines.push(`✗ … et ${kept.length - 8} autres`);
    notify([`${plural(deleted.length, 'branche supprimée', 'branches supprimées')}${kept.length ? `, ${kept.length} gardée${kept.length > 1 ? 's' : ''}` : ''}${stopped ? ` (arrêt : ${stopped})` : ''}.`, ...lines].join('\n'),
      { tone: kept.length ? 'warn' : 'ok', title: 'Branches' });
  }
  await loadBranches();
}

/** The bar above the list: select the safe ones, delete the selection. */
function selectionBar(rows) {
  const selectable = rows.filter(({ b }) => b.state !== 'open');
  const chosen = selectable.filter(({ integ, b }) => mine.branchSel.has(keyOf(integ, b)));
  const safe = safeBranches(selectable);
  const redraw = () => updateTodo();
  const del = h('button', { class: 'button small button-danger', type: 'button', disabled: !chosen.length }, `Supprimer la sélection (${chosen.length})`);
  del.onclick = () => deleteBranches(chosen, { button: del, safeOnly: chosen.every(({ b }) => SAFE.includes(b.state)) });
  return h('div', { class: 'branches-bar' },
    h('button', { class: 'button small', type: 'button', disabled: !safe.length, onclick: () => { for (const r of safe) mine.branchSel.add(keyOf(r.integ, r.b)); redraw(); } },
      `Cocher les ${safe.length} sans risque`),
    h('button', { class: 'button small button-ghost', type: 'button', disabled: !chosen.length, onclick: () => { mine.branchSel.clear(); redraw(); } }, 'Tout décocher'),
    del);
}

/** Detail of the « À faire » line: the branches of each repository shown, those to sort out first. */
export function renderBranches(list) {
  const host = document.getElementById('branches-detail');
  if (!host) return;
  const repos = list
    .map((integ) => ({ integ, data: mine.branches?.[integ.id] }))
    .filter(({ data }) => data?.branches?.length)
    .map(({ integ, data }) => ({ integ, data, toSort: data.branches.filter((b) => b.state !== 'open').length }))
    .filter(({ toSort }) => toSort)
    .sort((a, b) => b.toSort - a.toSort || a.integ.displayName.localeCompare(b.integ.displayName));
  if (!repos.length) {
    host.replaceChildren();
    return;
  }
  const order = { alone: 0, closed: 1, merged: 2, empty: 3, open: 4 };
  const rows = repos.flatMap(({ integ, data }) => data.branches.map((b) => ({ integ, b })));
  host.replaceChildren(
    h('section', { class: 'batch branches' },
      h('h2', {}, 'Branches ouvertes sur les dépôts'),
      h('p', { class: 'muted small' },
        'Toutes les branches autres que la branche principale. « Sans pull request » : du travail jamais proposé, à ouvrir en pull request ou à supprimer. ',
        '« Déjà fusionnée » ou « rien de plus » : la branche peut partir sans rien perdre. Une branche dont la pull request est ouverte ne se supprime pas d’ici.'),
      selectionBar(rows),
      repos.map(({ integ, data }) =>
        h('div', { class: 'branches-repo' },
          h('h3', {}, extLink(`https://github.com/${integ.owner}/${integ.repoName}/branches`, `${integ.owner}/${integ.repoName}`),
            data.total > data.branches.length ? h('span', { class: 'muted small' }, ` · ${data.branches.length} premières sur ${data.total}`) : null),
          h('div', { class: 'table-wrap' },
            h('table', { class: 'table table-compact' },
              h('tbody', {},
                [...data.branches].sort((x, y) => order[x.state] - order[y.state] || x.name.localeCompare(y.name)).map((b) => {
                  const buttons = [];
                  if (['alone', 'closed'].includes(b.state) && b.ahead !== 0) {
                    const pr = h('button', { class: `button small${b.state === 'alone' ? ' button-primary' : ''}`, type: 'button' }, 'Ouvrir la PR');
                    pr.onclick = () => act(integ, b, 'pr', pr);
                    buttons.push(pr);
                  }
                  if (b.state !== 'open') {
                    const del = h('button', { class: 'button small button-ghost', type: 'button' }, 'Supprimer');
                    del.onclick = () => act(integ, b, 'delete', del);
                    buttons.push(del);
                  }
                  const check = b.state === 'open'
                    ? null
                    : h('input', {
                        type: 'checkbox',
                        'aria-label': `Choisir ${b.name}`,
                        checked: mine.branchSel.has(keyOf(integ, b)),
                        onchange: (e) => {
                          if (e.target.checked) mine.branchSel.add(keyOf(integ, b));
                          else mine.branchSel.delete(keyOf(integ, b));
                          updateTodo();
                        },
                      });
                  return h('tr', { class: b.state === 'open' ? 'row-disabled' : null },
                    h('td', { class: 'branch-check' }, check),
                    h('td', { class: 'branch-name' }, extLink(`https://github.com/${integ.owner}/${integ.repoName}/tree/${b.name.split('/').map(encodeURIComponent).join('/')}`, b.name)),
                    h('td', {}, stateText(b, data.base)),
                    h('td', { class: 'muted' }, b.date ? formatDate(b.date) : ''),
                    h('td', { class: 'branch-actions' }, h('div', { class: 'row' }, buttons)));
                }))))))),
  );
}
