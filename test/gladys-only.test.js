// Security rule: the app only ever reaches repositories named gladys-….

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub } from '../src/github.js';
import { startFakeGitHub } from './fakes/github.js';
import { FORM, startWorld } from './world.js';

test('the GitHub client refuses any repository not named gladys-…, before calling GitHub', async () => {
  const fake = await startFakeGitHub();
  try {
    fake.addRepo('alice/private-notes', { 'README.md': 'secret' });
    fake.addRepo('alice/gladys-pool', { 'README.md': 'pool' });
    const gh = new GitHub({ apiUrl: fake.url, token: 'test-token', onlyGladys: true, allowRepos: ['GladysAssistant/integration-template-js'] });
    const before = fake.requests.length;
    await assert.rejects(gh.get('/repos/alice/private-notes'), /seuls les dépôts gladys-… sont autorisés/);
    await assert.rejects(gh.readFile('alice', 'private-notes', 'README.md'), /seuls les dépôts gladys-…/);
    await assert.rejects(gh.get(`${fake.url}/repos/alice/private-notes/issues`), /seuls les dépôts gladys-…/);
    await assert.rejects(gh.get('/repositories/123'), /identifiant de dépôt/);
    assert.equal(fake.requests.length, before, 'nothing sent to GitHub');
    assert.equal((await gh.get('/repos/alice/gladys-pool')).name, 'gladys-pool');
    assert.equal((await gh.get('/repos/Alice/GLADYS-pool')).name, 'gladys-pool', 'any letter case');
  } finally {
    await fake.close();
  }
});

test('the official template stays allowed', async () => {
  const fake = await startFakeGitHub();
  try {
    const gh = new GitHub({ apiUrl: fake.url, token: 'test-token', onlyGladys: true, allowRepos: ['GladysAssistant/integration-template-js'] });
    assert.doesNotThrow(() => gh.guard('POST', '/repos/GladysAssistant/integration-template-js/generate'));
    assert.throws(() => gh.guard('GET', '/repos/GladysAssistant/Gladys'), /gladys-…/);
  } finally {
    await fake.close();
  }
});

test('a launch on a repository name without gladys- is refused', async () => {
  const world = await startWorld();
  try {
    const { status, body } = await world.call('POST', 'launches', { ...FORM, repoName: 'oral-b' });
    assert.equal(status, 400);
    assert.match(body.details.repoName, /doit commencer par gladys-/);
    const ref = await world.call('POST', 'launches', { ...FORM, referenceRepo: 'alice/my-ci' });
    assert.equal(ref.status, 400);
    assert.match(ref.body.details.referenceRepo, /gladys-/);
  } finally {
    await world.close();
  }
});
