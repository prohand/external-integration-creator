import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORM, startWorld } from './world.js';
import { openSecret } from './fakes/github.js';

const REAL = { ...FORM, simulate: false };
const stepsOf = (launch) => Object.fromEntries(launch.stepList.map((s) => [s.id, s]));
const summary = (launch) => JSON.stringify(launch.stepList.map((s) => [s.id, s.status, s.message]));

test('a real launch creates and sets up the repository, end to end', async () => {
  const world = await startWorld();
  try {
    await world.call('PUT', 'settings', { claudeToken: 'sk-ant-oat01-real-secret-0123456789abcdefABCD' });
    const { status, body } = await world.call('POST', 'launches', REAL);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.simulate, false);
    const done = await world.settle(body.id);
    assert.equal(done.status, 'done', summary(done));

    const repo = world.github.repos.get('alice/gladys-oral-b');
    assert.ok(repo, 'repository generated from the template');
    const files = world.github.filesOf(repo);
    const manifest = JSON.parse(files['gladys-assistant-integration.json']);
    assert.equal(manifest.name, 'Oral-B');
    assert.equal(manifest.docker_image, 'ghcr.io/alice/gladys-oral-b:1.0.0');
    assert.ok(files['docs/de.md'] && files['docs/es.md']);
    assert.match(files['.github/workflows/claude.yml'], /claude-code-action@v1/);
    assert.match(files['.github/workflows/ci.yml'], /workflow_dispatch/);
    assert.equal(JSON.parse(files['package.json']).name, 'gladys-oral-b');
    assert.equal(files['docs/fr.md'].includes('Template'), false);

    assert.equal(repo.settings.allow_squash_merge, true);
    assert.equal(repo.settings.allow_merge_commit, false);
    assert.equal(repo.settings.delete_branch_on_merge, true);
    assert.equal(repo.settings.security_and_analysis.secret_scanning.status, 'enabled');
    assert.deepEqual(repo.security, {}, 'Dependabot alerts and fixes: unchecked by default');
    assert.equal(stepsOf(done).security.status, 'skipped');
    assert.deepEqual(repo.workflowPermissions, { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true });
    assert.deepEqual(repo.topics, ['gladys-assistant-integration']);
    assert.equal(repo.subscribed, false, 'default watch mode: issues and pull requests, not the whole repository');
    assert.equal(done.watchMode, 'custom');
    assert.deepEqual([...repo.labels.keys()], ['claude', 'en cours', 'publication']);
    assert.equal(openSecret(world.github, repo.secrets.CLAUDE_CODE_OAUTH_TOKEN.encrypted_value), 'sk-ant-oat01-real-secret-0123456789abcdefABCD');

    const [issue] = repo.issues;
    assert.match(issue.body, /^@claude /);
    assert.deepEqual(issue.labels, ['en cours', 'claude']);
    assert.equal(done.links.issue, 'https://github.com/alice/gladys-oral-b/issues/1');
    assert.equal(done.issueNumber, 1);

    // The idea is now "in progress" on the dashboard, and waits for the forum batch.
    const dash = (await world.call('GET', 'dashboard')).body;
    const oral = dash.columns.progress.find((i) => i.key === 'idea:28');
    assert.equal(oral.reservedLocally, true);
    assert.equal(oral.repo, 'alice/gladys-oral-b');
    const batch = (await world.call('GET', 'forum/batch')).body;
    assert.deepEqual(batch.reserve.pending.map((p) => p.displayName), ['Oral-B']);
    assert.ok(!JSON.stringify(done).includes('real-secret'));

    // The same repository cannot be launched twice.
    assert.equal((await world.call('POST', 'launches', REAL)).status, 409);
  } finally {
    await world.close();
  }
});

test('every step can be run again without breaking anything', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', REAL);
    await world.settle(body.id);
    const expected = {
      'check-name': /déjà réservé/,
      'create-repo': /Dépôt déjà créé/,
      customize: /Déjà personnalisé/,
      labels: /Étiquettes/,
      issue: /Issue déjà créée : #1/,
      reservation: /En cours/,
    };
    for (const [step, message] of Object.entries(expected)) {
      assert.equal((await world.call('POST', `launches/${body.id}/steps/${step}/retry`)).status, 200);
      const again = stepsOf(await world.settle(body.id))[step];
      assert.equal(again.status, 'done', `${step}: ${again.message}`);
      assert.match(again.message, message);
    }
    const repo = world.github.repos.get('alice/gladys-oral-b');
    assert.equal(repo.issues.length, 1, 'no second issue');
    assert.equal(world.github.repos.size, 2, 'no second repository');
    assert.equal(world.app.db.read().reservations.length, 1);
  } finally {
    await world.close();
  }
});

test('a missing permission on a non-essential step gives a warning, named', async () => {
  const world = await startWorld();
  world.github.deny['DELETE /repos/alice/gladys-oral-b/subscription'] = 'watching=write';
  try {
    const { body } = await world.call('POST', 'launches', REAL);
    const done = await world.settle(body.id);
    const steps = stepsOf(done);
    assert.equal(steps.watch.status, 'warning');
    assert.match(steps.watch.message, /Droit manquant sur le jeton GitHub : Watching.*suivi/);
    assert.equal(steps.issue.status, 'done', 'the launch goes on');
    assert.equal(steps.reservation.status, 'done');
    assert.equal(done.status, 'warning');

    // Once the right is given, "Relancer" fixes it.
    delete world.github.deny['DELETE /repos/alice/gladys-oral-b/subscription'];
    await world.call('POST', `launches/${body.id}/steps/watch/retry`);
    assert.equal((await world.settle(body.id)).status, 'done');
  } finally {
    await world.close();
  }
});

test('a missing permission on an essential step stops the launch', async () => {
  const world = await startWorld();
  world.github.deny['POST /repos/GladysAssistant/integration-template-js/generate'] = 'administration=write';
  try {
    const { body } = await world.call('POST', 'launches', REAL);
    const done = await world.settle(body.id);
    const steps = stepsOf(done);
    assert.equal(steps['create-repo'].status, 'error');
    assert.match(steps['create-repo'].message, /Administration \(écriture\) : sert à créer le dépôt/);
    assert.equal(steps['wait-branch'].status, 'todo');
    assert.equal(world.app.db.read().reservations.length, 0);
  } finally {
    await world.close();
  }
});

test('without the template flag, the template is copied with the Git Data API', async () => {
  const world = await startWorld({ github: { isTemplate: false } });
  world.github.branchDelay = 2; // the branch shows up after a few polls
  try {
    const { body } = await world.call('POST', 'launches', REAL);
    const done = await world.settle(body.id);
    assert.equal(done.status, 'done', summary(done));
    assert.match(stepsOf(done)['create-repo'].log.map((l) => l.message).join('\n'), /Copie du modèle par l’API Git Data/);
    const files = world.github.filesOf(world.github.repos.get('alice/gladys-oral-b'));
    assert.equal(files['README.md'].startsWith('# Oral-B'), true, 'personalized on top of the copy');
    assert.ok(files['CHANGELOG.md'] && files['test-only'] === undefined);
    assert.equal(JSON.parse(files['gladys-assistant-integration.json']).name, 'Oral-B');
  } finally {
    await world.close();
  }
});

test('a branch that never shows up stops the launch; Relancer resumes it', async () => {
  const world = await startWorld({ env: { BRANCH_WAIT_SECONDS: '0.1' } });
  world.github.branchDelay = 1000;
  try {
    const { body } = await world.call('POST', 'launches', REAL);
    const done = await world.settle(body.id);
    const steps = stepsOf(done);
    assert.equal(steps['wait-branch'].status, 'error');
    assert.match(steps['wait-branch'].message, /n’existe toujours pas/);
    world.github.repos.get('alice/gladys-oral-b').createdDelay = 0;
    await world.call('POST', `launches/${body.id}/steps/wait-branch/retry`);
    assert.equal((await world.settle(body.id)).status, 'done');
  } finally {
    await world.close();
  }
});

test('an existing repository of someone else is never reused', async () => {
  const world = await startWorld();
  world.github.addRepo('alice/gladys-oral-b', { 'README.md': 'mine' });
  try {
    const { body } = await world.call('POST', 'launches', REAL);
    const done = await world.settle(body.id);
    assert.equal(stepsOf(done)['check-name'].status, 'error');
    assert.match(stepsOf(done)['check-name'].message, /Le dépôt alice\/gladys-oral-b existe déjà/);
    assert.equal(world.github.filesOf(world.github.repos.get('alice/gladys-oral-b'))['README.md'], 'mine');
  } finally {
    await world.close();
  }
});

test('a real launch needs a GitHub token', async () => {
  const world = await startWorld({ githubToken: '' });
  try {
    const { status, body } = await world.call('POST', 'launches', REAL);
    assert.equal(status, 400);
    assert.match(body.error, /Réglages/);
  } finally {
    await world.close();
  }
});

test('the token check names the missing permissions without changing anything', async () => {
  const world = await startWorld();
  world.github.addRepo('alice/gladys-existing', { 'README.md': 'x' });
  world.github.addRepo('alice/private-notes', { 'README.md': 'x' }); // never touched: not gladys-…
  try {
    const ok = (await world.call('POST', 'github/check')).body;
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.login, 'alice');
    assert.equal(ok.repo, 'alice/gladys-existing');
    assert.equal(ok.expiresAt, '2027-02-25T10:00:00.000Z');
    const status = Object.fromEntries(ok.permissions.map((p) => [p.key, p.status]));
    assert.deepEqual(status, {
      metadata: 'ok',
      administration: 'ok',
      contents: 'ok',
      issues: 'ok',
      actions: 'ok',
      secrets: 'ok',
      watching: 'ok',
      'workflows-write': 'unknown',
      'secrets-write': 'unknown',
    });
    const repo = world.github.repos.get('alice/gladys-existing');
    assert.deepEqual(repo.topics, [], 'nothing changed');
    assert.equal(repo.issues.length, 0);
    assert.deepEqual(Object.keys(repo.refs), ['main']);

    world.github.deny['PUT /repos/alice/gladys-existing/topics'] = 'administration=write';
    world.github.deny['POST /repos/alice/gladys-existing/issues'] = 'issues=write';
    const missing = (await world.call('POST', 'github/check')).body;
    assert.equal(missing.ok, false);
    assert.equal(missing.message, 'Droits manquants : Administration, Issues.');
  } finally {
    await world.close();
  }
});

test('the token check explains a refused token or a missing token', async () => {
  const world = await startWorld({ githubToken: 'expired' });
  try {
    const res = (await world.call('POST', 'github/check')).body;
    assert.equal(res.ok, false);
    assert.match(res.message, /Jeton GitHub refusé \(absent, expiré ou révoqué\)/);
  } finally {
    await world.close();
  }
  const none = await startWorld({ githubToken: '' });
  try {
    assert.match((await none.call('POST', 'github/check')).body.message, /Aucun jeton/);
  } finally {
    await none.close();
  }
});

test('each person launches with their own Claude token; no common token with accounts', async () => {
  const world = await startWorld({ env: { NO_PASSWORD: '', APP_PASSWORD: 'a-long-enough-pass' } });
  const session = () => {
    let cookie = '';
    return async (method, path, body) => {
      const res = await fetch(`${world.app.base}/api/${path}`, {
        method,
        headers: { 'x-requested-with': 'integration-studio', 'content-type': 'application/json', cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, body: await res.json() };
    };
  };
  try {
    await world.app.db.update((s) => {
      s.security = { requireMfa: false };
    });
    const admin = session();
    await admin('POST', 'auth/login', { username: 'admin', password: 'a-long-enough-pass' });
    // A common token saved by an older version: refused now, and deleted at startup.
    const refused = await admin('PUT', 'settings', { claudeToken: 'sk-ant-oat01-shared-secret-0123456789abcdefABCD' });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /Plus de jeton Claude commun/);
    await world.app.db.update((s) => {
      s.secrets.claudeToken = 'sk-ant-oat01-shared-secret-0123456789abcdefABCD';
    });
    assert.equal((await admin('GET', 'status')).body.claudeTokenSource, null, 'not used, even before it is deleted');
    assert.equal(await world.app.dropSharedClaudeToken(), true);
    assert.equal(world.app.db.read().secrets.claudeToken, undefined);
    assert.equal(await world.app.dropSharedClaudeToken(), false, 'once');
    const created = await admin('POST', 'users', { username: 'bob', role: 'member', password: 'temporary-password-1' });
    assert.equal(created.status, 200);

    const bob = session();
    await bob('POST', 'auth/login', { username: 'bob', password: 'temporary-password-1' });
    await bob('POST', 'account/password', { current: 'temporary-password-1', password: 'a fresh secret phrase' });
    assert.equal((await bob('GET', 'status')).body.claudeTokenSource, null);
    assert.equal((await bob('PUT', 'account/claude-token', { token: 'bad token' })).status, 400);
    const saved = await bob('PUT', 'account/claude-token', { token: 'sk-ant-oat01-bob-personal-secret-0123456789abcdefABCD' });
    assert.equal(saved.body.claudeTokenSet, true);
    assert.equal(JSON.stringify((await bob('GET', 'account')).body).includes('bob-personal'), false, 'never sent back');
    assert.equal((await bob('GET', 'status')).body.claudeTokenSource, 'personal');

    const launched = await bob('POST', 'launches', REAL);
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    assert.deepEqual(launched.body.launchedBy.username, 'bob');
    assert.equal(launched.body.claudeTokenSource, 'personal');
    assert.equal(JSON.stringify(launched.body).includes('bob-personal'), false);
    const settle = async (call, id) => {
      for (let i = 0; i < 500; i += 1) {
        const { body } = await call('GET', `launches/${id}`);
        if (body.status !== 'running') return body;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('launch still running');
    };
    const done = await settle(bob, launched.body.id);
    assert.equal(done.status, 'done', summary(done));
    const repo = world.github.repos.get('alice/gladys-oral-b');
    assert.equal(openSecret(world.github, repo.secrets.CLAUDE_CODE_OAUTH_TOKEN.encrypted_value), 'sk-ant-oat01-bob-personal-secret-0123456789abcdefABCD');

    // The admin has no personal token: no Claude on the launch (the token of bob is not used).
    const other = await admin('POST', 'launches', { ...REAL, ideaKey: undefined, displayName: 'Autre', repoName: 'gladys-autre' });
    assert.equal(other.body.claudeTokenSource, null);
    assert.equal(other.body.claude, false);
    const last = await settle(admin, other.body.id);
    assert.equal(last.status, 'done', summary(last));
    const repo2 = world.github.repos.get('alice/gladys-autre');
    assert.equal(repo2.secrets?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  } finally {
    await world.close();
  }
});

test('collaborators are invited and the watch mode follows the settings', async () => {
  const world = await startWorld();
  try {
    assert.equal((await world.call('GET', 'settings')).body.collaborators, 'guim31, cicoub13, William-De71, LM1LC3N7', 'default list');
    assert.equal((await world.call('PUT', 'settings', { collaborators: 'pas valide!' })).status, 400);
    await world.call('PUT', 'settings', {
      collaborators: '@guim31, cicoub13 alice ghost-account',
      collaboratorPermission: 'maintain',
      watch: 'participating',
    });
    const { body } = await world.call('POST', 'launches', REAL);
    const done = await world.settle(body.id);
    const steps = stepsOf(done);
    const repo = world.github.repos.get('alice/gladys-oral-b');
    assert.deepEqual(repo.collaborators, { guim31: 'maintain', cicoub13: 'maintain' }, 'the owner is not invited');
    assert.equal(steps.collaborators.status, 'warning', 'one account does not exist');
    assert.match(steps.collaborators.message, /Invitation envoyée à guim31, cicoub13 · échec : ghost-account/);
    assert.equal(repo.subscribed, false);
    assert.match(steps.watch.message, /participation et @mentions/);

    await world.call('PUT', 'settings', { collaborators: '', watch: 'ignore' });
    const other = await world.call('POST', 'launches', { ...REAL, displayName: 'Autre', repoName: 'gladys-autre', ideaKey: null });
    const second = stepsOf(await world.settle(other.body.id));
    assert.equal(second.collaborators.status, 'skipped');
    assert.equal(world.github.repos.get('alice/gladys-autre').ignored, true);
  } finally {
    await world.close();
  }
});

test('watch mode « issues et pull requests »: each new issue and PR is subscribed', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', REAL);
    const done = await world.settle(body.id);
    assert.match(stepsOf(done).watch.message, /issues et pull requests seulement/);
    const repo = world.github.repos.get('alice/gladys-oral-b');
    assert.equal(repo.subscribed, false);

    // First pass: the tracking issue.
    await world.app.threads.checkAll();
    assert.deepEqual(world.github.threadSubscriptions, [`I_alice/gladys-oral-b_${done.issueNumber}`]);

    // A pull request (Claude, Dependabot, a contributor…) and an issue arrive.
    repo.pulls.push({ number: 7, title: 'Bump x (security)', head: { ref: 'dependabot/npm/x' }, state: 'open' });
    repo.issues.push({ number: 8, title: 'Bug' });
    world.github.graphqlFails = new Set(['I_alice/gladys-oral-b_8']);
    await world.app.threads.checkAll();
    assert.ok(world.github.threadSubscriptions.includes('PR_alice/gladys-oral-b_7'));
    let integ = (await world.call('GET', `launches/${body.id}`)).body;
    assert.equal(integ.watchedUpTo, 7, 'stops at the failure: retried at the next pass');

    world.github.graphqlFails = new Set();
    await world.app.threads.checkAll();
    integ = (await world.call('GET', `launches/${body.id}`)).body;
    assert.equal(integ.watchedUpTo, 8);
    const count = world.github.threadSubscriptions.length;
    await world.app.threads.checkAll();
    assert.equal(world.github.threadSubscriptions.length, count, 'nothing subscribed twice');

    // Nothing created since the last pass (said by the search, 2 queries): the repository is not read.
    for (const item of [...repo.issues, ...repo.pulls]) item.created_at = '2020-01-01T00:00:00Z';
    let before = world.github.requests.length;
    await world.app.threads.checkAll();
    assert.deepEqual(world.github.requests.slice(before).map((r) => r.path), ['/search/issues', '/search/issues']);

    // The date of the check is kept with the integration: after a restart (a new watcher), still no read.
    const { ThreadWatcher } = await import('../src/live/threads.js');
    const restarted = new ThreadWatcher({ db: world.app.db, ghFor: world.app.threads.ghFor });
    before = world.github.requests.length;
    await restarted.checkAll();
    assert.deepEqual(world.github.requests.slice(before).map((r) => r.path), ['/search/issues', '/search/issues']);

    // A new issue: found by the search, the repository is read, the issue subscribed.
    repo.issues.push({ number: 9, title: 'Question', created_at: new Date().toISOString() });
    await world.app.threads.checkAll();
    assert.ok(world.github.threadSubscriptions.includes('I_alice/gladys-oral-b_9'));

    // Search down: every repository is read, as before.
    world.github.deny['GET /search/issues'] = 'metadata=read';
    before = world.github.requests.length;
    await world.app.threads.checkAll();
    assert.ok(world.github.requests.slice(before).some((r) => r.path === '/repos/alice/gladys-oral-b/issues'));
  } finally {
    await world.close();
  }
});

test('reminder: « Security alerts » to turn on by hand, until marked as done', async () => {
  const world = await startWorld();
  try {
    await world.settle((await world.call('POST', 'launches', { ...FORM, simulate: true })).body.id);
    assert.deepEqual((await world.call('GET', 'watch-reminders')).body, [], 'simulations are not listed');

    const first = await world.settle((await world.call('POST', 'launches', REAL)).body.id);
    const second = await world.settle(
      (await world.call('POST', 'launches', { ...REAL, displayName: 'Autre', repoName: 'gladys-autre', ideaKey: null })).body.id,
    );
    let list = (await world.call('GET', 'watch-reminders')).body;
    assert.deepEqual(list.map((r) => [r.repo, r.url]), [
      ['alice/gladys-oral-b', 'https://github.com/alice/gladys-oral-b'],
      ['alice/gladys-autre', 'https://github.com/alice/gladys-autre'],
    ]);
    assert.match(stepsOf(first).watch.message, /rappel dans « Mes intégrations »/);

    assert.equal((await world.call('POST', 'watch-reminders/done', {})).status, 400);
    assert.equal((await world.call('POST', 'watch-reminders/done', { ids: [first.id] })).body.count, 1);
    list = (await world.call('GET', 'watch-reminders')).body;
    assert.deepEqual(list.map((r) => r.id), [second.id]);
    assert.equal((await world.call('POST', 'watch-reminders/done', { all: true })).body.count, 1);
    assert.deepEqual((await world.call('GET', 'watch-reminders')).body, []);
  } finally {
    await world.close();
  }
});

test('Claude model and effort chosen in Réglages go into claude.yml', async () => {
  const world = await startWorld();
  try {
    assert.equal((await world.call('PUT', 'settings', { claudeModel: 'gpt-4' })).status, 400);
    assert.equal((await world.call('PUT', 'settings', { claudeEffort: 'huge' })).status, 400);
    await world.call('PUT', 'settings', {
      claudeToken: 'sk-ant-oat01-real-secret-0123456789abcdefABCD',
      claudeModel: 'Sonnet',
      claudeEffort: 'low',
    });
    assert.equal((await world.call('GET', 'settings')).body.claudeModel, 'sonnet');
    const done = await world.settle((await world.call('POST', 'launches', REAL)).body.id);
    assert.equal(done.claudeModel, 'sonnet');
    const yml = world.github.filesOf(world.github.repos.get('alice/gladys-oral-b'))['.github/workflows/claude.yml'];
    assert.match(yml, /claude_args: >-\n {12}--max-turns 100\n {12}--model sonnet\n {12}--effort low\n {12}--allowedTools /);

    // Back to the defaults: no --model nor --effort.
    await world.call('PUT', 'settings', { claudeModel: '', claudeEffort: '' });
    const other = await world.settle(
      (await world.call('POST', 'launches', { ...REAL, displayName: 'Autre', repoName: 'gladys-autre', ideaKey: null })).body.id,
    );
    assert.equal(other.status, 'done');
    const plain = world.github.filesOf(world.github.repos.get('alice/gladys-autre'))['.github/workflows/claude.yml'];
    assert.doesNotMatch(plain, /--model|--effort/);
  } finally {
    await world.close();
  }
});

test('fine-grained token: the watch step is skipped (GitHub does not allow it), the rest goes on', async () => {
  const FINE = 'github_pat_FineGrained0123456789abcdefABCD';
  const world = await startWorld({ githubToken: FINE });
  world.github.tokens[FINE] = 'alice';
  try {
    const done = await world.settle((await world.call('POST', 'launches', REAL)).body.id);
    const steps = stepsOf(done);
    assert.equal(done.status, 'done', summary(done));
    assert.equal(steps.watch.status, 'skipped');
    assert.match(steps.watch.message, /Jeton fine-grained : GitHub ne permet pas de régler le suivi/);
    assert.equal(done.watchMode, 'manual');
    assert.equal(world.github.authors.some((w) => w.path.endsWith('/subscription')), false, 'no subscription call');
    assert.equal((await world.call('GET', 'watch-reminders')).body.length, 1, 'the manual reminder is there');
  } finally {
    await world.close();
  }
});

test('security alerts and fixes: unchecked by default, applied when checked', async () => {
  const world = await startWorld();
  try {
    const done = await world.settle((await world.call('POST', 'launches', { ...REAL, actions: { security: true } })).body.id);
    assert.equal(stepsOf(done).security.status, 'done');
    assert.deepEqual(Object.keys(world.github.repos.get('alice/gladys-oral-b').security).sort(), [
      'automated-security-fixes',
      'private-vulnerability-reporting',
      'vulnerability-alerts',
    ]);
    const status = (await world.call('GET', 'status')).body;
    assert.equal(status.options.find((o) => o.key === 'security').default, false);
  } finally {
    await world.close();
  }
});

test('« Appliquer aux dépôts déjà lancés »: claude.yml of each repository gets the current turns, model and effort', async () => {
  const { updateClaudeArgs } = await import('../src/launch/texts.js');
  const yml = 'claude_args: >-\n            --max-turns 40\n            --model opus\n            --allowedTools "x"\n';
  assert.equal(
    updateClaudeArgs(yml, { maxTurns: 100, model: '', effort: 'low' }),
    'claude_args: >-\n            --max-turns 100\n            --effort low\n            --allowedTools "x"\n',
  );
  assert.equal(updateClaudeArgs('no args here\n', { maxTurns: 100 }), null, 'edited by hand: left alone');

  const world = await startWorld();
  try {
    await world.call('PUT', 'settings', { claudeToken: 'sk-ant-oat01-real-secret-0123456789abcdefABCD', claudeMaxTurns: 40 });
    const launched = await world.settle((await world.call('POST', 'launches', REAL)).body.id);
    const repo = world.github.repos.get('alice/gladys-oral-b');
    assert.match(world.github.filesOf(repo)['.github/workflows/claude.yml'], /--max-turns 40\n/);

    await world.call('PUT', 'settings', { claudeMaxTurns: 120, claudeModel: 'sonnet' });
    const { status, body } = await world.call('POST', 'settings/claude/apply');
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.results.map((r) => [r.repo, r.status]), [['alice/gladys-oral-b', 'updated']]);
    const yml2 = world.github.filesOf(repo)['.github/workflows/claude.yml'];
    assert.match(yml2, / {12}--max-turns 120\n {12}--model sonnet\n {12}--allowedTools /);
    assert.equal((await world.call('GET', `launches/${launched.id}`)).body.maxTurns, 120);

    // Again: nothing to change.
    assert.deepEqual((await world.call('POST', 'settings/claude/apply')).body.results.map((r) => r.status), ['unchanged']);

    // A repository where the Actions may not open pull requests (copied from a reference).
    repo.workflowPermissions = { default_workflow_permissions: 'write', can_approve_pull_request_reviews: false };
    const fixed = (await world.call('POST', 'settings/claude/apply')).body.results;
    assert.deepEqual(fixed.map((r) => r.status), ['updated', 'unchanged']);
    assert.match(fixed[0].message, /ouvrir les pull requests de Claude/);
    assert.deepEqual(repo.workflowPermissions, { default_workflow_permissions: 'write', can_approve_pull_request_reviews: true });
  } finally {
    await world.close();
  }
});
