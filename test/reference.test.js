// « Dépôt de référence » : the CI and repository options of a new integration
// copied from an existing repository instead of the template + config file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORM, startWorld } from './world.js';
import { parseReferenceRepo } from '../src/launch/reference.js';

const REAL = { ...FORM, simulate: false };
const stepsOf = (launch) => Object.fromEntries(launch.stepList.map((s) => [s.id, s]));
const summary = (launch) => JSON.stringify(launch.stepList.map((s) => [s.id, s.status, s.message]));

const REF_CI = 'name: CI\non:\n  push:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo reference\n';

/** A finished integration used as reference, with its own options. */
function addReference(github, { readable = true } = {}) {
  const repo = github.addRepo('bob/gladys-reference', {
    'README.md': '# Reference\n',
    '.github/workflows/ci.yml': REF_CI,
    '.github/workflows/codeql.yml': 'name: CodeQL\non: push\njobs: {}\n',
    '.github/workflows/release.yml': 'name: Release\non: workflow_dispatch\njobs:\n  r:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node .github/scripts/changelog-release.mjs "$v"\n      - run: node .github/scripts/missing.mjs\n',
    '.github/scripts/changelog-release.mjs': 'console.log(1);\n',
    '.github/scripts/unused.mjs': 'console.log(2);\n',
    '.github/workflows/claude.yml': 'name: their own claude\n',
    '.github/dependabot.yml': 'version: 2\nupdates: []\n',
  });
  repo.readable = readable;
  if (readable) {
    Object.assign(repo, {
      has_issues: true,
      has_wiki: true,
      allow_squash_merge: false,
      allow_merge_commit: true,
      allow_rebase_merge: true,
      allow_auto_merge: false,
      delete_branch_on_merge: false,
      security_and_analysis: { secret_scanning: { status: 'disabled' }, secret_scanning_push_protection: { status: 'disabled' } },
    });
    repo.security['vulnerability-alerts'] = true;
    repo.workflowPermissions = { default_workflow_permissions: 'write', can_approve_pull_request_reviews: false };
  }
  repo.labels.set('bug', { name: 'bug', color: 'd73a4a', description: 'Something is broken' });
  repo.labels.set('zigbee', { name: 'zigbee', color: '00ff00', description: '' });
  return repo;
}

test('parseReferenceRepo: owner/repo, GitHub links accepted', () => {
  assert.equal(parseReferenceRepo(' bob/gladys-x '), 'bob/gladys-x');
  assert.equal(parseReferenceRepo('https://github.com/bob/gladys-x.git'), 'bob/gladys-x');
  assert.equal(parseReferenceRepo(''), '');
  assert.equal(parseReferenceRepo('bob'), null);
  assert.equal(parseReferenceRepo('bob/x/y'), null);
  assert.equal(parseReferenceRepo('bob/..'), null);
});

test('real launch with a reference repository: its CI and options are copied', async () => {
  const world = await startWorld();
  try {
    addReference(world.github);
    assert.equal((await world.call('PUT', 'settings', { referenceRepo: 'bob/missing' })).status, 400, 'checked on save');
    assert.equal((await world.call('PUT', 'settings', { referenceRepo: 'not a repo' })).status, 400);
    const saved = await world.call('PUT', 'settings', {
      referenceRepo: 'https://github.com/bob/gladys-reference',
      claudeToken: 'sk-ant-oat01-real-secret-0123456789abcdefABCD',
    });
    assert.equal(saved.body.referenceRepo, 'bob/gladys-reference');
    assert.equal((await world.call('GET', 'status')).body.referenceRepo, 'bob/gladys-reference');

    const { body } = await world.call('POST', 'launches', { ...REAL, actions: { security: true } });
    const done = await world.settle(body.id);
    assert.equal(done.status, 'done', summary(done));
    const steps = stepsOf(done);

    const repo = world.github.repos.get('alice/gladys-oral-b');
    const files = world.github.filesOf(repo);
    // CI: the reference's ci.yml (with workflow_dispatch added), its other workflows and Dependabot.
    assert.match(files['.github/workflows/ci.yml'], /echo reference/);
    assert.match(files['.github/workflows/ci.yml'], /workflow_dispatch/);
    assert.equal(files['.github/workflows/codeql.yml'], 'name: CodeQL\non: push\njobs: {}\n');
    assert.equal(files['.github/dependabot.yml'], 'version: 2\nupdates: []\n');
    // The scripts the copied workflows run come along (not the others).
    assert.equal(files['.github/scripts/changelog-release.mjs'], 'console.log(1);\n');
    assert.equal(files['.github/scripts/unused.mjs'], undefined);
    assert.ok(steps.customize.log.some((l) => /missing\.mjs : utilisé par un workflow, mais absent du dépôt de référence/.test(l.message)));
    assert.match(files['.github/workflows/claude.yml'], /claude-code-action/, 'the app writes its own claude.yml');
    assert.doesNotMatch(files['.github/workflows/claude.yml'], /their own claude/);
    assert.ok(files['.github/workflows/store-check.yml']);
    assert.ok(steps.customize.log.some((l) => /CI copiée depuis bob\/gladys-reference/.test(l.message)));

    // Options of the reference, not of config/repo-settings.json.
    assert.equal(repo.settings.allow_squash_merge, false);
    assert.equal(repo.settings.allow_merge_commit, true);
    assert.equal(repo.settings.has_wiki, true);
    assert.equal(repo.settings.delete_branch_on_merge, false);
    assert.equal(repo.settings.security_and_analysis.secret_scanning.status, 'disabled');
    assert.deepEqual(Object.keys(repo.security), ['vulnerability-alerts'], 'only what the reference has');
    // Except the pull requests of Claude: the Actions must be allowed to open them.
    assert.deepEqual(repo.workflowPermissions, { default_workflow_permissions: 'write', can_approve_pull_request_reviews: true });
    assert.match(steps.actions.message, /autorisées quand même : Claude ouvre ses pull requests/);
    assert.deepEqual([...repo.labels.keys()], ['bug', 'zigbee']);
    assert.match(steps['repo-settings'].message, /dépôt de référence bob\/gladys-reference/);
    // Topics stay those of the config file (specific to each integration).
    assert.deepEqual(repo.topics, ['gladys-assistant-integration']);
    assert.equal(done.referenceRepo, 'bob/gladys-reference');
  } finally {
    await world.close();
  }
});

test('reference chosen at launch; unreadable options fall back to the config file', async () => {
  const world = await startWorld();
  try {
    addReference(world.github, { readable: false });
    await world.call('PUT', 'settings', { referenceRepo: 'bob/gladys-reference' });
    // Left empty on the form: no reference for this launch.
    const plain = await world.call('POST', 'launches', { ...REAL, referenceRepo: '' });
    const first = await world.settle(plain.body.id);
    assert.equal(first.status, 'done', summary(first));
    assert.doesNotMatch(world.github.filesOf(world.github.repos.get('alice/gladys-oral-b'))['.github/workflows/ci.yml'], /echo reference/);
    assert.match(stepsOf(first)['repo-settings'].message, /config\/repo-settings\.json/);

    assert.equal((await world.call('POST', 'launches', { ...REAL, repoName: 'gladys-x', referenceRepo: 'bad' })).status, 400);
    const other = await world.call('POST', 'launches', { ...REAL, displayName: 'Autre', repoName: 'gladys-autre', ideaKey: null });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    const done = await world.settle(other.body.id);
    assert.equal(done.status, 'done', summary(done));
    const repo = world.github.repos.get('alice/gladys-autre');
    assert.match(world.github.filesOf(repo)['.github/workflows/ci.yml'], /echo reference/, 'CI still copied');
    // Merge options and Actions permissions not visible: config/repo-settings.json.
    assert.equal(repo.settings.allow_squash_merge, true);
    assert.deepEqual(repo.workflowPermissions, { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true });
    assert.deepEqual([...repo.labels.keys()], ['bug', 'zigbee'], 'labels are readable');
    assert.ok(stepsOf(done).customize.log.some((l) => /Options de fusion : non visibles/.test(l.message)));
  } finally {
    await world.close();
  }
});

test('simulated launch reads the reference without writing anything', async () => {
  const world = await startWorld();
  try {
    addReference(world.github);
    const writes = world.writes().length;
    const { body } = await world.call('POST', 'launches', { ...FORM, referenceRepo: 'bob/gladys-reference' });
    const done = await world.settle(body.id);
    assert.equal(done.status, 'done', summary(done));
    assert.match(stepsOf(done).customize.data.preview['.github/workflows/codeql.yml'], /CodeQL/);
    assert.equal(world.writes().length, writes);
  } finally {
    await world.close();
  }
});
