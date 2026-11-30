// -----------------------------------------------------------------------------
// Import of existing repositories, invitations, « Issues et PR ».
// One part of the application: see ../app.js, which installs the parts in order
// on the shared `app` object.
// -----------------------------------------------------------------------------

import { Cache } from '../cache.js';
import { withSource } from '../github.js';
import { STEPS } from '../launch/steps.js';
import { MANIFEST as FEATURES_MANIFEST } from '../live/features.js';
import { openThreads } from '../live/inbox.js';
import { CLAUDE_WORKFLOW, MAX_PAGES, acceptInvitation, findCandidates, findShared, importFields, listInvitations } from '../live/import.js';
import { sealSecret } from '../crypto.js';
import { ApiError } from '../web.js';

/** @param {object} app - what the parts share (see ../app.js) */
export function installImport(app) {
  const { claudeSource, claudeTokenFor, config, db, ghFor, githubSource, githubTokenFor, patchInteg, resolveOwner, router, runner } = app;

  // --- « Importer des dépôts existants »: Gladys integrations not launched from this app ---
  const IMPORT_BATCH = 50;
  const importCache = new Cache(10 * 60_000);
  const knownRepos = () => new Set(db.read().integrations.filter((i) => !i.simulate).map((i) => `${i.owner}/${i.repoName}`.toLowerCase()));

  const needGithubToken = (who) => {
    if (!githubTokenFor(who.user.id)) throw new ApiError(400, 'Aucun jeton GitHub : collez le vôtre dans « Mon compte », ou un jeton commun dans « Réglages ».');
  };

  // scope=shared: other accounts' repositories on which the token's user can push.
  router.get('/api/import/candidates', async ({ query, auth: who }) => {
    needGithubToken(who);
    const owner = await resolveOwner(who.user.id, { strict: true });
    if (!owner) throw new ApiError(400, 'Réglez le compte ou l’organisation GitHub cible (Mon compte ou Réglages).');
    const shared = query.get('scope') === 'shared';
    const find = shared ? findShared : findCandidates;
    const scope = shared ? 'shared' : 'owner';
    // Kept 10 minutes: hundreds of manifests are read (each opening of the panel
    // asked them for every tab, to show the counts). « Actualiser » reads again.
    const { value, fetchedAt } = await importCache.get(
      `import:${who.user.id}:${scope}:${owner}`,
      () => withSource('liste des dépôts à importer', () => find(ghFor(who.user.id), owner, knownRepos())),
      { force: query.get('refresh') === '1' },
    );
    // Imported since: no longer offered.
    const known = knownRepos();
    // Removed from the list on purpose: still offered, but not checked.
    const removed = new Set(db.read().removedRepos ?? []);
    const candidates = value.candidates
      .filter((c) => !known.has(`${c.owner}/${c.repoName}`.toLowerCase()))
      .map((c) => (removed.has(`${c.owner}/${c.repoName}`.toLowerCase()) ? { ...c, removed: true } : c));
    return {
      owner,
      scope,
      // A fine-grained token only sees the repositories of its own resource owner: never those of other accounts.
      fineGrained: githubTokenFor(who.user.id).startsWith('github_pat_'),
      ...value,
      candidates,
      imported: value.candidates.length - candidates.length,
      maxRepos: MAX_PAGES * 100,
      fetchedAt: new Date(fetchedAt).toISOString(),
    };
  });

  // « Issues et PR »: open issues and pull requests of the integrations (GitHub search, kept 5 minutes).
  const threadsCache = new Cache(5 * 60_000);
  router.get('/api/threads', async ({ query, auth: who }) => {
    needGithubToken(who);
    const list = db.read().integrations.filter((i) => !i.simulate && i.repoCreated && i.owner && i.repoName);
    const { value, fetchedAt, stale, error } = await threadsCache.get(`threads:${who.user.id}`, () => openThreads(ghFor(who.user.id), list), {
      force: query.get('refresh') === '1',
    });
    return {
      ...value,
      owner: await resolveOwner(who.user.id),
      fetchedAt: new Date(fetchedAt).toISOString(),
      warning: stale ? `Liste de ${new Date(fetchedAt).toLocaleTimeString('fr-FR')} : ${error.message}` : null,
    };
  });

  // Invitations to collaborate waiting for the token's user (« Invitations » tab).
  router.get('/api/import/invitations', async ({ auth: who }) => {
    needGithubToken(who);
    try {
      return { invitations: await withSource('invitations', () => listInvitations(ghFor(who.user.id))) };
    } catch (err) {
      if (err.status === 403 || err.status === 404) {
        throw new ApiError(400, `GitHub refuse la lecture des invitations avec ce jeton (${err.message}). Utilisez un jeton classique (ghp_…) avec le scope repo : voir le README, « Accepter les invitations ».`);
      }
      throw err;
    }
  });

  router.post('/api/import/invitations/:id/accept', async ({ params, auth: who }) => {
    needGithubToken(who);
    if (!/^\d+$/.test(params.id)) throw new ApiError(400, 'Invitation invalide.');
    if (config.dryRun) throw new ApiError(409, 'Mode simulation (DRY_RUN) : rien n’est accepté.');
    // Security: only an invitation to a gladys-… repository (the list only has those).
    const invitation = (await listInvitations(ghFor(who.user.id))).find((i) => String(i.id) === params.id);
    if (!invitation) throw new ApiError(404, 'Invitation introuvable : seules les invitations à un dépôt gladys-… sont prises en compte.');
    try {
      await acceptInvitation(ghFor(who.user.id), params.id);
      importCache.clearPrefix(`import:${who.user.id}:`); // a new repository with my rights
    } catch (err) {
      // GitHub does not let a fine-grained token accept an invitation, whatever its permissions.
      if ((err.status === 403 || err.status === 404) && githubTokenFor(who.user.id).startsWith('github_pat_')) {
        throw new ApiError(400, 'GitHub ne permet pas d’accepter une invitation avec un jeton fine-grained (github_pat_…) : il faut un jeton classique (ghp_…) avec le scope repo. Voir le README, « Accepter les invitations ». Ou acceptez-la sur GitHub (lien « Voir »).');
      }
      throw err;
    }
    return { ok: true };
  });

  router.post('/api/import', async ({ body, auth: who }) => {
    const repos = Array.isArray(body?.repos) ? body.repos.map(String) : [];
    if (!repos.length) throw new ApiError(400, 'Aucun dépôt choisi.');
    // The page sends small batches: never drop repositories without saying so.
    if (repos.length > IMPORT_BATCH) throw new ApiError(400, `${IMPORT_BATCH} dépôts au plus par envoi.`);
    if (config.dryRun) throw new ApiError(409, 'Mode simulation (DRY_RUN) : rien n’est importé.');
    const gh = ghFor(who.user.id);
    const token = claudeTokenFor(who.user.id);
    return withSource('import', async () => {
      const results = [];
      // GitHub limit reached (or known to be): the rest is not tried, every call would fail.
      let stopped = gh.exhausted()?.message ?? null;
      // Manifest and claude.yml of every repository of the batch, read together
      // (1 GraphQL call instead of 2 REST calls per repository).
      const todo = stopped ? [] : repos.filter((full) => /^[^/]+\/[^/]+$/.test(full) && !knownRepos().has(full.toLowerCase()));
      const files = todo.flatMap((full) => {
        const [owner, repo] = full.split('/');
        return [FEATURES_MANIFEST, CLAUDE_WORKFLOW].map((path) => ({ owner, repo, path, ref: 'HEAD' }));
      });
      const texts = files.length ? await gh.readFiles(files).catch(() => []) : [];
      const knownFiles = new Map(todo.map((full, n) => [full, { manifest: texts[2 * n], claudeYml: texts[2 * n + 1] }]));
      for (const full of repos) {
        const [owner, repoName] = full.split('/');
        if (!owner || !repoName) {
          results.push({ repo: full, status: 'error', message: 'nom de dépôt invalide' });
          continue;
        }
        if (stopped) {
          results.push({ repo: full, status: 'error', notTried: true, message: `non tenté : ${stopped}` });
          continue;
        }
        if (knownRepos().has(full.toLowerCase())) {
          results.push({ repo: full, status: 'skipped', message: 'déjà dans « Mes intégrations »' });
          continue;
        }
        try {
          const fields = await importFields(gh, owner, repoName, { known: knownFiles.get(full) });
          const notes = [];
          // Claude's secret: only when asked (the repository may use someone else's subscription).
          if (fields.claude && body?.claudeSecret && token) {
            const path = `/repos/${owner}/${repoName}/actions/secrets`;
            const key = await gh.get(`${path}/public-key`);
            await gh.put(`${path}/CLAUDE_CODE_OAUTH_TOKEN`, { encrypted_value: await sealSecret(key.key, token), key_id: key.key_id });
            notes.push('secret Claude enregistré');
          }
          const message = 'Dépôt importé : pas lancé depuis l’appli.';
          const created = await runner.create({
            ...fields,
            simulate: false,
            imported: { at: new Date().toISOString(), by: who.user.username },
            repoCreated: true,
            actions: {},
            launchedBy: { id: who.user.id, username: who.user.username, virtual: Boolean(who.virtual) },
            claudeTokenSource: fields.claude ? claudeSource(who.user.id) : null,
            githubTokenSource: githubSource(who.user.id),
          });
          await patchInteg(created.id, (target) => {
            for (const step of STEPS) target.steps[step.id] = { status: 'done', message };
          });
          // Imported again on purpose: no longer « removed ».
          await db.update((state) => {
            if (state.removedRepos) state.removedRepos = state.removedRepos.filter((r) => r !== full.toLowerCase());
          });
          if (!fields.claude) notes.push('pas de claude.yml : « Demander à Claude » indisponible');
          if (fields.release) notes.push(`publiée en v${fields.release.version}`);
          results.push({ repo: full, status: 'imported', id: created.id, message: notes.join(', ') || 'importée' });
        } catch (err) {
          results.push({ repo: full, status: 'error', message: err.message });
          if (err.rateLimit || err.retryAfter) stopped = err.message;
        }
      }
      return { results, stopped };
    });
  });

  Object.assign(app, { importCache, threadsCache });
}
