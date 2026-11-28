// Batches: several ideas launched one after the other from the dashboard, then
// one « Je prends : » message in the community topic for all of them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptySteps } from '../src/launch/runner.js';
import { startWorld } from './world.js';

const IDEAS = ['idea:28', 'idea:29', 'idea:N15']; // Oral-B, Météo Truc, Velux (free in the fake tracker)

async function settleBatch(world, id, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await world.call('GET', `batches/${id}`);
    if (body.status === 'done') return body;
    if (Date.now() > end) throw new Error(`batch still running: ${JSON.stringify(body)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const topicPosts = (world) => world.forum.posts.filter((p) => p.topic_id === 10385);

test('a real batch: launches one after the other, then ONE forum message', async () => {
  const world = await startWorld();
  try {
    await world.connectForum();
    const before = topicPosts(world).length;
    const { status, body } = await world.call('POST', 'batches', { ideaKeys: IDEAS, simulate: false });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.launches.length, 3);
    assert.deepEqual(body.launches.map((l) => l.displayName), ['Oral-B', 'Météo Truc', 'Velux']);

    const done = await settleBatch(world, body.id);
    assert.deepEqual(done.launches.map((l) => l.status), ['done', 'done', 'done'], JSON.stringify(done.launches));
    assert.equal(done.forum.status, 'posted', JSON.stringify(done.forum));
    assert.equal(done.forum.count, 3);

    // One message for the three, in the « Je prends : » format.
    const posts = topicPosts(world).slice(before);
    assert.equal(posts.length, 1);
    assert.match(posts[0].raw, /^Je prends :\n\n- Oral-B : .+\n- Météo Truc : .+\n- Velux : .+\n$/);
    assert.equal((await world.call('GET', 'forum/batch')).body.reserve.pending.length, 0, 'nothing left to announce');
    for (const l of done.launches) {
      const integ = (await world.call('GET', `launches/${l.id}`)).body;
      assert.equal(integ.links.forum, done.forum.url);
      assert.equal(integ.batchId, body.id);
    }

    // One after the other: each launch starts when the previous one is over.
    const launches = await Promise.all(done.launches.map(async (l) => (await world.call('GET', `launches/${l.id}`)).body));
    for (let i = 1; i < launches.length; i += 1) {
      const prevEnd = launches[i - 1].stepList.at(-1).finishedAt;
      const start = launches[i].stepList[0].startedAt;
      assert.ok(start >= prevEnd, `${launches[i].displayName} started before the end of ${launches[i - 1].displayName}`);
    }
    assert.ok(world.github.repos.get('alice/gladys-velux'));
    assert.equal((await world.call('GET', 'batches')).body[0].id, body.id);
  } finally {
    await world.close();
  }
});

test('nothing is created when one idea is not ready', async () => {
  const world = await startWorld();
  try {
    const count = async () => (await world.call('GET', 'launches')).body.length;
    assert.equal((await world.call('POST', 'batches', { ideaKeys: ['idea:28'] })).status, 400, 'at least 2');
    assert.equal((await world.call('POST', 'batches', { ideaKeys: ['idea:28', 'idea:nope'] })).status, 404);
    const taken = (await world.call('GET', 'dashboard')).body.columns.exists[0].key;
    const refused = await world.call('POST', 'batches', { ideaKeys: ['idea:28', taken] });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /n’est plus libre/);
    assert.equal(await count(), 0);
  } finally {
    await world.close();
  }
});

test('without forum account the message waits in « Mes intégrations »; simulation posts nothing', async () => {
  const world = await startWorld();
  try {
    // Simulation first (it reserves nothing): no message.
    const before = world.forum.posts.length;
    const sim = await world.call('POST', 'batches', { ideaKeys: IDEAS, simulate: true });
    assert.equal(sim.status, 200, JSON.stringify(sim.body));
    const simDone = await settleBatch(world, sim.body.id);
    assert.equal(simDone.simulate, true);
    assert.equal(simDone.forum, null);
    assert.equal(world.forum.posts.length, before);

    const { body } = await world.call('POST', 'batches', { ideaKeys: IDEAS.slice(0, 2), simulate: false, claude: false });
    const done = await settleBatch(world, body.id);
    assert.equal(done.forum.status, 'pending');
    assert.match(done.forum.message, /à poster depuis « Mes intégrations »/);
    const pending = (await world.call('GET', 'forum/batch')).body.reserve;
    assert.deepEqual(pending.pending.map((p) => p.displayName), ['Oral-B', 'Météo Truc']);
    assert.match(pending.message, /^Je prends :/);
  } finally {
    await world.close();
  }
});

test('a batch stopped by a restart goes on with the launches never started', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'batches', { ideaKeys: IDEAS, simulate: true });
    await settleBatch(world, body.id);
    // As if the app stopped after the first launch.
    const [, second, third] = body.ids;
    await world.app.db.update((s) => {
      s.batches.find((b) => b.id === body.id).status = 'running';
      for (const integ of s.integrations) if ([second, third].includes(integ.id)) integ.steps = emptySteps();
    });
    assert.deepEqual((await world.call('GET', `batches/${body.id}`)).body.launches.map((l) => l.status), ['done', 'waiting', 'waiting']);
    await world.app.resumeBatches();
    const done = await settleBatch(world, body.id);
    assert.deepEqual(done.launches.map((l) => l.status), ['done', 'done', 'done']);
  } finally {
    await world.close();
  }
});
