import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORM, startWorld } from './world.js';
import { branchState } from '../src/app/branches.js';

const REPO = 'alice/gladys-oral-b';

test('branch states: open pull request, merged, nothing more than main, closed, alone', () => {
  assert.equal(branchState({ ahead: 3, pr: { state: 'OPEN' } }), 'open');
  assert.equal(branchState({ ahead: 2, pr: { state: 'MERGED' } }), 'merged', 'squash merge: commits left, still merged');
  assert.equal(branchState({ ahead: 0, pr: null }), 'empty');
  assert.equal(branchState({ ahead: 1, pr: { state: 'CLOSED' } }), 'closed');
  assert.equal(branchState({ ahead: 4, pr: null }), 'alone');
  assert.equal(branchState({ ahead: null, pr: null }), 'alone', 'not known: shown, never taken as empty');
});

test('« Mes intégrations »: branches left open, read together, then a PR opened or the branch deleted', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);
    const gh = world.github;
    const repo = gh.repos.get(REPO);
    gh.addPull(REPO, { title: 'Bump deps', branch: 'dependabot/npm/x' });
    gh.pushBranch(REPO, 'claude/issue-1-20261130', ['feat: widgets', 'fix: tests'], []);
    const merged = gh.addPull(REPO, { title: 'Fix', branch: 'fix/merged' });
    merged.state = 'closed';
    merged.merged_at = new Date().toISOString();
    repo.refs['old/empty'] = repo.refs.main;

    const before = gh.branchQueries?.length ?? 0;
    const read = (await world.call('GET', 'branches?force=1')).body[body.id];
    assert.equal((gh.branchQueries?.length ?? 0) - before, 1, 'one GraphQL call for the repositories');
    const states = Object.fromEntries(read.branches.map((b) => [b.name, [b.state, b.ahead]]));
    assert.deepEqual(states, {
      'claude/issue-1-20261130': ['alone', 2],
      'dependabot/npm/x': ['open', 1],
      'fix/merged': ['merged', 1],
      'old/empty': ['empty', 0],
    });
    assert.equal(read.base, 'main');
    assert.ok(!('main' in states), 'the default branch is never listed');

    // Kept 30 minutes: no new call without « Actualiser ».
    await world.call('GET', 'branches');
    assert.equal((gh.branchQueries?.length ?? 0) - before, 1);

    // Never the default branch, never a branch whose pull request is open.
    const main = await world.call('POST', `launches/${body.id}/branches/delete`, { branch: 'main' });
    assert.equal(main.status, 409);
    assert.ok('main' in repo.refs);
    const open = await world.call('POST', `launches/${body.id}/branches/delete`, { branch: 'dependabot/npm/x' });
    assert.equal(open.status, 409);
    assert.match(open.body.error, /pull request #\d+ de dependabot\/npm\/x est ouverte/);
    assert.ok('dependabot/npm/x' in repo.refs);

    const deleted = await world.call('POST', `launches/${body.id}/branches/delete`, { branch: 'fix/merged' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(deleted.body.deleted, true);
    assert.ok(!('fix/merged' in repo.refs));
    const again = await world.call('POST', `launches/${body.id}/branches/delete`, { branch: 'fix/merged' });
    assert.equal(again.body.alreadyGone, true, 'already deleted: no error');

    // « Ouvrir la PR »: Claude's work proposed on main.
    const pr = await world.call('POST', `launches/${body.id}/branches/pr`, { branch: 'claude/issue-1-20261130' });
    assert.equal(pr.status, 200, JSON.stringify(pr.body));
    const opened = repo.pulls.find((p) => p.number === pr.body.number);
    assert.equal(opened.head.ref, 'claude/issue-1-20261130');
    assert.equal(opened.base.ref, 'main');
    assert.match(opened.title, /^Oral-B : travail de Claude/);

    const after = (await world.call('GET', 'branches')).body[body.id];
    const now = Object.fromEntries(after.branches.map((b) => [b.name, b.state]));
    assert.deepEqual(now, { 'claude/issue-1-20261130': 'open', 'dependabot/npm/x': 'open', 'old/empty': 'empty' }, 'read again after a change');
  } finally {
    await world.close();
  }
});

test('branches: GraphQL down, nothing known and nothing shown (no REST call per repository)', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);
    world.github.graphqlDown = true;
    const calls = world.github.calls;
    const read = (await world.call('GET', 'branches?force=1')).body;
    assert.deepEqual(read, {});
    assert.equal(world.github.calls - calls, 1, 'only the GraphQL call');
  } finally {
    await world.close();
  }
});

test('« Supprimer la sélection »: branches read again first, safe ones deleted, the others kept', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);
    const gh = world.github;
    const repo = gh.repos.get(REPO);
    repo.refs['old/a'] = repo.refs.main;
    repo.refs['old/b'] = repo.refs.main;
    const merged = gh.addPull(REPO, { title: 'Fix', branch: 'fix/merged' });
    merged.state = 'closed';
    merged.merged_at = new Date().toISOString();
    gh.addPull(REPO, { title: 'Bump', branch: 'dependabot/x' });
    gh.pushBranch(REPO, 'claude/work', ['feat: x'], []);
    await world.call('GET', 'branches?force=1');
    // Read as empty, then work pushed on it before the deletion: kept.
    gh.pushBranch(REPO, 'old/b', ['feat: late'], []);

    const item = (branch) => ({ id: body.id, branch });
    const done = await world.call('POST', 'branches/delete', {
      safeOnly: true,
      items: ['old/a', 'fix/merged', 'old/b', 'dependabot/x', 'claude/work', 'main', 'old/none'].map(item),
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const outcomes = Object.fromEntries(done.body.results.map((r) => [r.branch, r.outcome]));
    assert.deepEqual(outcomes, {
      'old/a': 'deleted',
      'fix/merged': 'deleted',
      'old/b': 'refused',
      'dependabot/x': 'refused',
      'claude/work': 'refused',
      main: 'refused',
      'old/none': 'gone',
    });
    assert.ok(!('old/a' in repo.refs) && !('fix/merged' in repo.refs));
    assert.ok('old/b' in repo.refs && 'dependabot/x' in repo.refs && 'claude/work' in repo.refs && 'main' in repo.refs);

    // Chosen one by one (not « sans risque »): the work goes too, never an open pull request.
    const chosen = await world.call('POST', 'branches/delete', { items: ['claude/work', 'dependabot/x'].map(item) });
    assert.deepEqual(chosen.body.results.map((r) => [r.branch, r.outcome]), [['claude/work', 'deleted'], ['dependabot/x', 'refused']]);

    const tooMany = await world.call('POST', 'branches/delete', { items: Array.from({ length: 26 }, (_, i) => item(`b${i}`)) });
    assert.equal(tooMany.status, 400);
  } finally {
    await world.close();
  }
});

test('many branches: deleted in the background, the page follows the progress', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);
    const repo = world.github.repos.get(REPO);
    const names = Array.from({ length: 30 }, (_, i) => `old/b${i}`);
    for (const name of names) repo.refs[name] = repo.refs.main;
    world.github.addPull(REPO, { title: 'Bump', branch: 'dependabot/y' });
    await world.call('GET', 'branches?force=1');

    const items = [...names, 'dependabot/y'].map((branch) => ({ id: body.id, branch }));
    const started = await world.call('POST', 'branches/delete-job', { safeOnly: true, items });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.job.total, 31, 'more than 25: one job, no packs');

    let job;
    for (let i = 0; i < 200; i += 1) {
      ({ job } = (await world.call('GET', 'branches/delete-job')).body);
      if (job.finishedAt) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(job.finishedAt, 'over');
    assert.deepEqual([job.done, job.deleted, job.keptCount], [31, 30, 1]);
    assert.match(job.kept[0].message, /pull request #\d+ ouverte/);
    assert.ok(names.every((n) => !(n in repo.refs)));
    assert.ok('dependabot/y' in repo.refs);
  } finally {
    await world.close();
  }
});

test('branches: the page gets { branches, progress }, kept on disk for a restart (shown without reading GitHub)', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { createApp } = await import('../src/app.js');
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);
    world.github.repos.get(REPO).refs['old/x'] = world.github.repos.get(REPO).refs.main;

    const first = (await world.call('GET', 'branches?progress=1')).body;
    assert.equal(first.progress, null, 'read within the few seconds waited');
    assert.deepEqual(first.branches[body.id].branches.map((b) => [b.name, b.state]), [['old/x', 'empty']]);
    const saved = JSON.parse(readFileSync(join(world.app.config.dataDir, 'branches-cache.json'), 'utf8'));
    assert.ok(saved.entries.some(([id]) => id === body.id));

    // A restart: shown at once from the disk, no GraphQL call.
    const again = createApp({ config: world.app.config, db: world.app.db });
    await again.auth.init();
    await new Promise((resolve) => again.server.listen(0, '127.0.0.1', resolve));
    try {
      const queries = world.github.branchQueries?.length ?? 0;
      const res = await fetch(`http://127.0.0.1:${again.server.address().port}/api/branches?progress=1`);
      const restarted = await res.json();
      assert.deepEqual(restarted.branches[body.id].branches.map((b) => b.name), ['old/x']);
      assert.equal(world.github.branchQueries?.length ?? 0, queries, 'from the disk');
    } finally {
      again.server.closeAllConnections();
      await new Promise((resolve) => again.server.close(resolve));
    }
  } finally {
    await world.close();
  }
});
