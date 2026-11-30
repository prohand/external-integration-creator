// -----------------------------------------------------------------------------
// « Mes intégrations »: branches left open on the repositories (a line of
// « À faire » and its detail), with « Ouvrir la PR » and « Supprimer ».
// -----------------------------------------------------------------------------

import { api, ask, extLink, formatDate, h, isLoggedOut, notify, notifyError } from '../ui.js';
import { firstDevelopment, mine } from './mine-list.js';
import { updateTodo } from './mine.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;

/** Branches of the repositories (read with GraphQL by the server, kept 30 minutes). */
let branchesTimer = null;

/**
 * Branches of the repositories. The server answers within a few seconds with what it knows
 * (kept on disk across restarts) and reads the rest in the background: asked again every
 * 5 seconds while it reads. On an error, the branches known so far stay shown.
 */
export async function loadBranches({ force = false } = {}) {
  if (!mine.list.some((i) => !i.simulate && i.repoCreated)) return;
  clearTimeout(branchesTimer);
  try {
    const { branches, progress } = await api(`branches?progress=1${force ? '&force=1' : ''}`);
    mine.branches = branches;
    mine.branchesProgress = progress;
  } catch {
    mine.branchesProgress = null; // out of reach: what was known stays, the next visit asks again
  }
  if (mine.branchesProgress && location.hash.startsWith('#/mes-integrations') && !isLoggedOut()) branchesTimer = setTimeout(() => loadBranches(), 5000);
  updateTodo();
}

/** « lecture des dépôts 340 / 1131 » while the branches are read, else null. */
export function branchesReading() {
  const p = mine.branchesProgress;
  return p ? `lecture des branches sur GitHub : ${p.done.toLocaleString('fr-FR')} / ${p.total.toLocaleString('fr-FR')}` : null;
}

/**
 * Branches to sort out among `list` (the integrations shown): all but those with an open
 * pull request. Never those of an integration in first development (not published yet):
 * its branches are the work in progress, sorted out once it is published.
 */
export function branchesToSort(list) {
  return list.filter((integ) => !firstDevelopment(integ))
    .flatMap((integ) => (mine.branches?.[integ.id]?.branches ?? []).filter((b) => b.state !== 'open').map((b) => ({ integ, b })));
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
 * Deletes `items` ([{ integ, b }]) in the background on the server, one after the other:
 * the page follows it (« À faire » shows the progress) and can be left meanwhile. With
 * `safeOnly`, the server keeps a branch that got work since it was read.
 */
export async function deleteBranches(items, { safeOnly = false } = {}) {
  if (!items.length) return;
  const work = items.filter(({ b }) => !SAFE.includes(b.state));
  const repos = new Set(items.map(({ integ }) => integ.id)).size;
  const question = [
    `Supprimer ${plural(items.length, 'branche')} sur ${plural(repos, 'dépôt')} ?`,
    work.length
      ? `Dont ${plural(work.length, 'branche')} avec du travail sans pull request : ce travail ne sera plus sur aucune branche.`
      : 'Toutes déjà fusionnées ou sans rien de plus que la branche principale : rien n’est perdu.',
    'Chaque branche est relue juste avant : une branche dont la pull request est ouverte n’est jamais supprimée. La suppression continue même si vous quittez la page.',
  ].join('\n');
  if (!(await ask(question, { ok: `Supprimer (${items.length})`, danger: true }))) return;
  try {
    const done = await api('branches/delete-job', { method: 'POST', body: { safeOnly, items: items.map(({ integ, b }) => ({ id: integ.id, branch: b.name })) } });
    if (done.simulated) {
      notify('Mode simulation : rien n’a été supprimé.', { tone: 'warn' });
      return;
    }
    mine.deleteJob = done.job;
    for (const { integ, b } of items) mine.branchSel.delete(keyOf(integ, b));
    updateTodo();
    followDeletion();
  } catch (err) {
    notifyError(err.message);
  }
}

let deletionTimer = null;

/** Follows the deletion running on the server (also after coming back to the page). */
export async function followDeletion() {
  clearTimeout(deletionTimer);
  try {
    const { job } = await api('branches/delete-job');
    const wasRunning = mine.deleteJob && !mine.deleteJob.finishedAt;
    mine.deleteJob = job;
    if (job && !job.finishedAt) {
      if (location.hash.startsWith('#/mes-integrations') && !isLoggedOut()) deletionTimer = setTimeout(followDeletion, 1500);
    } else if (job && wasRunning) {
      // Just over: the result, then the branches read again.
      const lines = job.kept.slice(0, 8).map((r) => `✗ ${r.repo} · ${r.branch} : ${r.message ?? r.outcome}`);
      if (job.keptCount > 8) lines.push(`✗ … et ${job.keptCount - 8} autres`);
      notify([`${plural(job.deleted, 'branche supprimée', 'branches supprimées')}${job.keptCount ? `, ${job.keptCount} gardée${job.keptCount > 1 ? 's' : ''}` : ''}${job.stopped ? ` (arrêt : ${job.stopped})` : ''}.`, ...lines].join('\n'),
        { tone: job.keptCount ? 'warn' : 'ok', title: 'Branches' });
      await loadBranches();
    }
  } catch {
    // the server out of reach: tried again at the next visit
  }
  updateTodo();
}

/** « Suppression des branches : 12 / 45 », with a bar (null when none runs). */
export function deletionProgress() {
  const job = mine.deleteJob;
  if (!job || job.finishedAt) return null;
  const fill = h('span');
  fill.style.width = `${job.total ? ((job.done / job.total) * 100).toFixed(1) : 0}%`;
  const wait = job.waitingUntil ? Math.max(0, Math.ceil((new Date(job.waitingUntil).getTime() - Date.now()) / 1000)) : 0;
  return {
    title: `Suppression des branches : ${job.done} / ${job.total}`,
    text: [
      `${plural(job.deleted, 'supprimée', 'supprimées')}`,
      job.keptCount ? `${job.keptCount} gardée${job.keptCount > 1 ? 's' : ''}` : null,
      wait ? `GitHub demande une pause : reprise dans ${wait} s` : 'une à la fois, comme GitHub le demande ; vous pouvez quitter la page',
    ].filter(Boolean).join(' · '),
    bar: h('span', { class: 'quota-bar deletion-bar' }, fill),
  };
}

/** The bar above the list: select the safe ones, delete the selection. */
function selectionBar(rows) {
  const selectable = rows.filter(({ b }) => b.state !== 'open');
  const chosen = selectable.filter(({ integ, b }) => mine.branchSel.has(keyOf(integ, b)));
  const safe = safeBranches(selectable);
  const redraw = () => updateTodo();
  const del = h('button', { class: 'button small button-danger', type: 'button', disabled: !chosen.length }, `Supprimer la sélection (${chosen.length})`);
  del.onclick = () => deleteBranches(chosen, { safeOnly: chosen.every(({ b }) => SAFE.includes(b.state)) });
  return h('div', { class: 'branches-bar' },
    h('button', { class: 'button small', type: 'button', disabled: !safe.length, onclick: () => { for (const r of safe) mine.branchSel.add(keyOf(r.integ, r.b)); redraw(); } },
      safe.length > 1 ? `Cocher les ${safe.length} sans risque` : 'Cocher celle sans risque'),
    h('button', { class: 'button small button-ghost', type: 'button', disabled: !chosen.length, onclick: () => { mine.branchSel.clear(); redraw(); } }, 'Tout décocher'),
    del);
}

/** Detail of the « À faire » line: the branches of each repository shown, those to sort out first. */
export function renderBranches(list) {
  const host = document.getElementById('branches-detail');
  if (!host) return;
  const repos = list
    .filter((integ) => !firstDevelopment(integ))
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
        '« Déjà fusionnée » ou « rien de plus » : la branche peut partir sans rien perdre. Une branche dont la pull request est ouverte ne se supprime pas d’ici. ',
        'Les intégrations en premier développement (pas encore publiées) ne sont pas listées : leurs branches sont le travail en cours.'),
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
