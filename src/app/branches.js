// -----------------------------------------------------------------------------
// « Mes intégrations »: branches left open on the repositories (work never merged,
// branches already merged and not deleted), with « Ouvrir la PR » and « Supprimer ».
// One part of the application: see ../app.js, which installs the parts in order
// on the shared `app` object.
// -----------------------------------------------------------------------------

import { withSource } from '../github.js';
import { ApiError } from '../web.js';

// Read with GraphQL (own quota), 20 repositories a call: kept 30 minutes, « Actualiser » forces.
const BRANCHES_TTL_MS = 30 * 60_000;
// Branches deleted per call of « Supprimer la sélection » (the page sends the rest after: no long request).
export const DELETE_BATCH_MAX = 25;
const SAFE = ['merged', 'empty'];

/**
 * Where a branch stands:
 * - open: its pull request is open (nothing to do here);
 * - merged: its pull request was merged (the branch can go);
 * - empty: nothing more than the default branch (the branch can go);
 * - closed: its pull request was closed without merging;
 * - alone: commits without any pull request (work never proposed).
 */
export function branchState(branch) {
  if (branch.pr?.state === 'OPEN') return 'open';
  if (branch.pr?.state === 'MERGED') return 'merged';
  if (branch.ahead === 0) return 'empty';
  if (branch.pr?.state === 'CLOSED') return 'closed';
  return 'alone';
}

/** @param {object} app - what the parts share (see ../app.js) */
export function installBranches(app) {
  const { auth, config, db, ghFor, router, runner } = app;
  const known = new Map(); // integration id -> { at (ms), value }

  const repoPath = (integ) => `/repos/${integ.owner}/${integ.repoName}`;
  const base = (integ) => integ.defaultBranch || 'main';

  /** Branches of `list` not read for 30 minutes, read together (one GraphQL call per 20). */
  async function readMissing(list, force) {
    const stale = list.filter((i) => force || !(Date.now() - (known.get(i.id)?.at ?? 0) < BRANCHES_TTL_MS));
    const byClient = new Map();
    for (const integ of stale) {
      const gh = ghFor(integ.launchedBy?.id);
      if (!byClient.has(gh)) byClient.set(gh, []);
      byClient.get(gh).push(integ);
    }
    for (const [gh, group] of byClient) {
      if (!gh.token) continue;
      const read = await gh.readBranches(group.map((i) => ({ owner: i.owner, repo: i.repoName, base: base(i) }))).catch(() => []);
      group.forEach((integ, n) => {
        if (read[n]) known.set(integ.id, { at: Date.now(), value: read[n] });
      });
    }
  }

  router.get('/api/branches', async ({ query }) => {
    const force = query.get('force') === '1';
    const list = db.read().integrations.filter((i) => !i.simulate && i.repoCreated);
    await withSource('branches', () => readMissing(list, force));
    const out = {};
    for (const integ of list) {
      const value = known.get(integ.id)?.value;
      if (!value) continue;
      out[integ.id] = {
        base: base(integ),
        total: value.total,
        branches: value.branches.map((b) => ({ ...b, state: branchState(b) })),
      };
    }
    return out;
  });

  /** The branch of a real integration, never its default branch. */
  function branchOf(params, body) {
    const integ = runner.find(params.id);
    if (integ.simulate || !integ.repoCreated) throw new ApiError(409, 'Pas de dépôt réel pour cette intégration.');
    const branch = String(body?.branch ?? '').trim();
    if (!branch || branch.length > 250) throw new ApiError(400, 'Branche manquante.');
    if (branch === base(integ)) throw new ApiError(409, `${branch} est la branche principale du dépôt : elle ne se supprime pas.`);
    return { integ, branch };
  }

  const forget = (integ) => known.delete(integ.id);

  // « Ouvrir la PR »: the work of a branch proposed on the default branch.
  router.post('/api/launches/:id/branches/pr', async ({ params, body }) => {
    const { integ, branch } = branchOf(params, body);
    if (config.dryRun) return { simulated: true };
    const title = branch.startsWith('claude/') ? `${integ.displayName} : travail de Claude (${branch})` : branch;
    const { data } = await ghFor(integ.launchedBy?.id).post(`${repoPath(integ)}/pulls`, {
      title,
      head: branch,
      base: base(integ),
      body: `Branche \`${branch}\` restée sans pull request.\n\nPull request ouverte par External Integration Studio.`,
    });
    forget(integ);
    return { number: data.number, url: data.html_url };
  });

  /**
   * « Supprimer la sélection »: up to DELETE_BATCH_MAX branches of any repositories. The
   * repositories are read again first (one GraphQL call per 20): a branch whose pull request
   * is open now is never deleted, and with `safeOnly` a branch that got work since (no
   * longer merged or empty) is kept. One call to GitHub per branch deleted.
   */
  router.post('/api/branches/delete', async ({ body, auth: who }) => {
    const items = Array.isArray(body?.items) ? body.items : [];
    if (!items.length) throw new ApiError(400, 'Aucune branche choisie.');
    if (items.length > DELETE_BATCH_MAX) throw new ApiError(400, `${DELETE_BATCH_MAX} branches au plus par envoi.`);
    const safeOnly = body?.safeOnly === true;
    const integs = new Map();
    for (const item of items) {
      const integ = runner.find(String(item?.id ?? ''));
      if (integ.simulate || !integ.repoCreated) throw new ApiError(409, `${integ.displayName} : pas de dépôt réel.`);
      integs.set(integ.id, integ);
    }
    if (config.dryRun) return { simulated: true, results: items.map((i) => ({ id: i.id, branch: i.branch, outcome: 'simulated' })) };
    await withSource('branches', () => readMissing([...integs.values()], true));
    const results = [];
    let stopped = null;
    for (const item of items) {
      const integ = integs.get(String(item.id));
      const branch = String(item?.branch ?? '').trim();
      const result = { id: integ.id, branch, repo: `${integ.owner}/${integ.repoName}` };
      results.push(result);
      if (stopped) {
        Object.assign(result, { outcome: 'not-tried', message: stopped });
        continue;
      }
      const fresh = known.get(integ.id)?.value;
      const now = fresh?.branches.find((b) => b.name === branch);
      const state = now ? branchState(now) : null;
      if (!branch || branch === base(integ)) Object.assign(result, { outcome: 'refused', message: 'branche principale' });
      else if (!fresh) Object.assign(result, { outcome: 'refused', message: 'branches du dépôt illisibles pour l’instant' });
      else if (!now) Object.assign(result, { outcome: 'gone', message: 'déjà supprimée' });
      else if (state === 'open') Object.assign(result, { outcome: 'refused', message: `pull request #${now.pr.number} ouverte` });
      else if (safeOnly && !SAFE.includes(state)) Object.assign(result, { outcome: 'refused', message: 'a reçu du travail depuis la lecture : gardée' });
      else {
        try {
          const { status } = await withSource('branches', () =>
            ghFor(integ.launchedBy?.id).request('DELETE', `${repoPath(integ)}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, { allow: [404, 422] }),
          );
          Object.assign(result, status === 204 || status === 200 ? { outcome: 'deleted' } : { outcome: 'gone', message: 'déjà supprimée' });
        } catch (err) {
          Object.assign(result, { outcome: 'error', message: err.message });
          // GitHub's limit: the rest is not tried (no call wasted).
          if (err.rateLimit || /^Limite/.test(err.message)) stopped = err.message;
        }
      }
    }
    for (const integ of integs.values()) forget(integ);
    const deleted = results.filter((r) => r.outcome === 'deleted');
    if (deleted.length && !who.virtual) {
      await auth.audit(`${deleted.length} branche${deleted.length > 1 ? 's' : ''} supprimée${deleted.length > 1 ? 's' : ''} : ${deleted.map((r) => `${r.repo}:${r.branch}`).join(', ')}`, { actor: who.user.username });
    }
    return { results, stopped };
  });

  // « Supprimer »: never the default branch, never a branch whose pull request is open.
  router.post('/api/launches/:id/branches/delete', async ({ params, body, auth: who }) => {
    const { integ, branch } = branchOf(params, body);
    if (config.dryRun) return { simulated: true };
    const gh = ghFor(integ.launchedBy?.id);
    const open = await gh.get(`${repoPath(integ)}/pulls?state=open&head=${encodeURIComponent(`${integ.owner}:${branch}`)}&per_page=1`);
    if (Array.isArray(open) && open.length) {
      throw new ApiError(409, `La pull request #${open[0].number} de ${branch} est ouverte : fermez-la ou fusionnez-la d’abord.`);
    }
    const { status } = await gh.request('DELETE', `${repoPath(integ)}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, {
      allow: [404, 422],
    });
    forget(integ);
    if (!who.virtual) await auth.audit(`Branche ${branch} supprimée de ${integ.owner}/${integ.repoName}`, { actor: who.user.username });
    return { deleted: status !== 404 && status !== 422, alreadyGone: status === 404 || status === 422 };
  });
}
