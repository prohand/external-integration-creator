// -----------------------------------------------------------------------------
// « Mes intégrations »: Claude on repositories already developed.
//   - « Jeton Claude »: my Claude token saved as the CLAUDE_CODE_OAUTH_TOKEN
//     secret of repositories that have claude.yml (replaces the current one);
//   - « Brancher Claude »: claude.yml, « Allow GitHub Actions to create and
//     approve pull requests », the secret and the tracking issue on a repository
//     without Claude, so that « Demander à Claude » works on it.
// One part of the application: see ../app.js, which installs the parts in order
// on the shared `app` object.
// -----------------------------------------------------------------------------

import { sealSecret } from '../crypto.js';
import { withSource } from '../github.js';
import { actionVersions, claudeWorkflow } from '../launch/texts.js';
import { CLAUDE_WORKFLOW, trackingIssue } from '../live/import.js';
import { ApiError } from '../web.js';

const MAX_IDS = 100;
const SECRET = 'CLAUDE_CODE_OAUTH_TOKEN';

/** @param {object} app - what the parts share (see ../app.js) */
export function installClaudeRepos(app) {
  const { auth, claudeSource, claudeTokenFor, config, db, ghFor, realInteg, router, runner, publisher } = app;

  /** The integrations of `body.ids` (100 at most), real repositories only. */
  function chosen(body) {
    const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.map(String))].slice(0, MAX_IDS) : [];
    if (!ids.length) throw new ApiError(400, 'Aucune intégration choisie.');
    return ids.map((id) => realInteg(id, { needIssue: false }));
  }

  /** My Claude token, else a clear error (nothing is tried). */
  function myToken(who) {
    const token = claudeTokenFor(who.user.id);
    if (!token) throw new ApiError(400, config.noPassword ? 'Aucun jeton Claude réglé : Réglages d’abord.' : 'Aucun jeton Claude réglé : mettez le vôtre dans « Mon compte → Claude ».');
    return token;
  }

  /** Whose subscription Claude now runs on in this repository (the queue of requests follows it). */
  const tokenFields = (who) => ({
    claudeTokenSource: claudeSource(who.user.id),
    claudeTokenBy: { id: who.user.id, username: who.user.username },
    claudeSecretAt: new Date().toISOString(),
  });

  async function putSecret(gh, integ, token) {
    const path = `/repos/${integ.owner}/${integ.repoName}/actions/secrets`;
    const key = await gh.get(`${path}/public-key`);
    await gh.put(`${path}/${SECRET}`, { encrypted_value: await sealSecret(key.key, token), key_id: key.key_id });
  }

  const busy = (integ) =>
    runner.active.has(integ.id) ? 'lancement en cours' : publisher.active.has(integ.id) ? 'publication en cours' : null;

  /**
   * Runs `one` on each integration, one after the other. At the GitHub limit, the
   * rest is not tried (every call would fail). Returns { results, stopped }.
   */
  async function eachRepo(list, one) {
    const results = [];
    let stopped = null;
    for (const integ of list) {
      const base = { id: integ.id, repo: `${integ.owner}/${integ.repoName}`, displayName: integ.displayName };
      const gh = ghFor(integ.launchedBy?.id);
      stopped ??= gh.exhausted()?.message ?? null;
      if (stopped) {
        results.push({ ...base, status: 'error', notTried: true, message: `non tenté : ${stopped}` });
        continue;
      }
      const running = busy(integ);
      if (running) {
        results.push({ ...base, status: 'skipped', message: `${running} : réessayez après` });
        continue;
      }
      try {
        results.push({ ...base, ...(await one(gh, integ)) });
      } catch (err) {
        results.push({ ...base, status: 'error', message: err.message });
        if (err.rateLimit || err.retryAfter) stopped = err.message;
      }
    }
    return { results, stopped };
  }

  const patch = (id, fields) =>
    db.update((s) => {
      const target = s.integrations.find((i) => i.id === id);
      if (target) Object.assign(target, fields);
    });

  const count = (results, status) => results.filter((r) => r.status === status).length;

  // --- « Jeton Claude »: the secret of repositories that already have claude.yml -------------
  router.post('/api/features/claude-secret', async ({ body, auth: who }) => {
    const list = chosen(body);
    const token = myToken(who);
    if (config.dryRun) return { simulated: true, results: [] };
    const done = await withSource('jeton Claude des dépôts', () =>
      eachRepo(list, async (gh, integ) => {
        if (!integ.claude) return { status: 'skipped', message: 'pas de claude.yml : « Brancher Claude » d’abord' };
        await putSecret(gh, integ, token);
        await patch(integ.id, tokenFields(who));
        return { status: 'updated', message: 'secret Claude enregistré' };
      }),
    );
    const saved = done.results.filter((r) => r.status === 'updated');
    if (saved.length && !who.virtual) {
      await auth.audit(`Jeton Claude enregistré comme secret ${SECRET} : ${saved.map((r) => r.repo).join(', ')}`, { actor: who.user.username });
    }
    return { ...done, updated: saved.length, skipped: count(done.results, 'skipped'), failed: count(done.results, 'error') };
  });

  // --- « Brancher Claude »: claude.yml, pull requests allowed, secret, tracking issue --------
  router.post('/api/features/claude-connect', async ({ body, auth: who }) => {
    const list = chosen(body);
    const token = myToken(who);
    if (config.dryRun) return { simulated: true, results: [] };
    const options = app.claudeOptions();
    const done = await withSource('brancher Claude', () =>
      eachRepo(list, async (gh, integ) => {
        if (integ.claude) return { status: 'skipped', message: 'Claude déjà branché (claude.yml présent)' };
        const repo = `/repos/${integ.owner}/${integ.repoName}`;
        const branch = integ.defaultBranch || 'main';
        const notes = [];
        const read = (path) => gh.request('GET', `${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, { allow: [404] });
        // claude.yml added by hand meanwhile: kept as it is.
        const current = await read(CLAUDE_WORKFLOW);
        if (current.status === 404) {
          // Same action versions as the repository's CI (as at launch).
          const ci = await read('.github/workflows/ci.yml');
          const ciText = ci.status === 404 ? '' : Buffer.from(ci.data?.content ?? '', 'base64').toString('utf8');
          const yml = claudeWorkflow({ ...actionVersions(ciText), maxTurns: options.maxTurns, model: options.claudeModel, effort: options.claudeEffort });
          await gh.put(`${repo}/contents/${CLAUDE_WORKFLOW}`, {
            message: 'ci(claude): Claude Code répond à @claude dans les issues et les pull requests',
            content: Buffer.from(yml).toString('base64'),
            branch,
          });
          notes.push('claude.yml ajouté');
        } else {
          notes.push('claude.yml déjà là');
        }
        // Claude opens its pull requests itself: refused by GitHub unless the Actions may.
        const prs = await app.allowActionsPrs(gh, `${integ.owner}/${integ.repoName}`);
        if (prs?.status === 'error') notes.push(prs.message);
        else if (prs) notes.push('pull requests de Claude autorisées');
        await putSecret(gh, integ, token);
        notes.push('secret Claude enregistré');
        // Where « Demander à Claude » writes (found again, or created without @claude: nothing starts).
        let issue = null;
        if (!integ.issueNumber) {
          issue = await trackingIssue(gh, integ.owner, integ.repoName);
          notes.push(`issue de suivi #${issue.number}`);
        }
        await patch(integ.id, {
          claude: true,
          ...options,
          ...tokenFields(who),
          ...(issue ? { issueNumber: issue.number, links: { ...integ.links, issue: issue.url } } : {}),
        });
        app.featuresCache.clear(`features:${integ.id}`);
        return { status: prs?.status === 'error' ? 'warning' : 'updated', message: notes.join(', ') };
      }),
    );
    const connected = done.results.filter((r) => ['updated', 'warning'].includes(r.status));
    if (connected.length && !who.virtual) {
      await auth.audit(`Claude branché (claude.yml, secret ${SECRET}) : ${connected.map((r) => r.repo).join(', ')}`, { actor: who.user.username });
    }
    return { ...done, updated: connected.length, skipped: count(done.results, 'skipped'), failed: count(done.results, 'error') };
  });
}
