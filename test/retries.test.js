// « Relancer » after an answer of GitHub lost on the way back (timeout, restart): what
// was done is taken back, never done twice (repository, tracking issue, release).
// And two launches of the same repository at once make one launch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORM, startWorld } from './world.js';
import { trackingIssue } from '../src/live/import.js';

const REPO = 'alice/gladys-oral-b';

/** Loses the answer of the first request matching `method` and `pattern`. */
function loseOnce(world, method, pattern) {
  let lost = 0;
  world.github.loseAnswer = (m, path) => m === method && pattern.test(path) && lost++ === 0;
  return () => lost;
}

const stepOf = (launch, id) => launch.stepList.find((s) => s.id === id);

test('repository created but answer lost: « Relancer » takes it back instead of being stuck', async () => {
  const world = await startWorld();
  try {
    const lost = loseOnce(world, 'POST', /\/generate$/);
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    const first = await world.settle(body.id);
    assert.equal(lost(), 1);
    assert.equal(stepOf(first, 'create-repo').status, 'error');
    assert.ok(world.github.repos.get(REPO), 'the repository exists on GitHub all the same');

    assert.equal((await world.call('POST', `launches/${body.id}/steps/create-repo/retry`)).status, 200);
    const again = await world.settle(body.id);
    assert.equal(stepOf(again, 'create-repo').status, 'done', JSON.stringify(stepOf(again, 'create-repo')));
    assert.equal(again.status, 'done', JSON.stringify(again.stepList.map((s) => [s.id, s.status])));
  } finally {
    await world.close();
  }
});

test('tracking issue created but answer lost: « Relancer » takes it back, @claude is not called twice', async () => {
  const world = await startWorld();
  try {
    loseOnce(world, 'POST', /\/issues$/);
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    const first = await world.settle(body.id);
    assert.notEqual(stepOf(first, 'issue').status, 'done');
    const repo = world.github.repos.get(REPO);
    assert.equal(repo.issues.length, 1);

    await world.call('POST', `launches/${body.id}/steps/issue/retry`);
    const again = await world.settle(body.id);
    assert.equal(stepOf(again, 'issue').status, 'done');
    assert.match(stepOf(again, 'issue').message, /déjà créée/);
    assert.equal(repo.issues.length, 1, 'no second issue');
    assert.equal(world.app.db.read().integrations[0].issueNumber, repo.issues[0].number);
  } finally {
    await world.close();
  }
});

test('release asked but answer lost: « Relancer » follows that release, no second version bump', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    assert.equal((await world.settle(body.id)).status, 'done');
    world.github.commitTo(REPO, 'main', { 'src/oralb.js': 'export {}\n' }, 'Add Oral-B client (#2)');
    world.ghcr.public.add(REPO);
    loseOnce(world, 'POST', /\/release\.yml\/dispatches$/);
    await world.call('POST', `launches/${body.id}/publish`);
    const first = await world.settlePublish(body.id);
    assert.equal(first.publish.stepList.find((s) => s.id === 'pub-release').status, 'error');

    await world.call('POST', `launches/${body.id}/publish/pub-release/retry`);
    const again = await world.settlePublish(body.id);
    const release = again.publish.stepList.find((s) => s.id === 'pub-release');
    assert.equal(release.status, 'done', JSON.stringify(release));
    const repo = world.github.repos.get(REPO);
    assert.equal(repo.dispatches.filter((d) => d.workflow === 'release.yml').length, 1, 'one release asked');
    assert.equal(again.release.version, '1.1.0');
  } finally {
    await world.close();
  }
});

test('two launches of the same repository at once: one launch', async () => {
  const world = await startWorld();
  try {
    const both = await Promise.all([0, 1].map(() => world.call('POST', 'launches', { ...FORM, simulate: false })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const ok = both.find((r) => r.status === 200);
    await world.settle(ok.body.id);
    assert.equal(world.app.db.read().integrations.length, 1);
  } finally {
    await world.close();
  }
});

test('tracking issue of an imported repository: a list that cannot be read creates nothing', async () => {
  const posted = [];
  const gh = {
    get: async () => {
      throw new Error('502 Bad Gateway');
    },
    post: async (path, body) => {
      posted.push(body);
      return { data: { number: 9, html_url: 'x' } };
    },
  };
  await assert.rejects(() => trackingIssue(gh, 'alice', 'gladys-x'), /illisibles/);
  assert.equal(await trackingIssue(gh, 'alice', 'gladys-x', { createIssue: false }), null);
  assert.equal(posted.length, 0);
});
