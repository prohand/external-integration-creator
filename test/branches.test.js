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
