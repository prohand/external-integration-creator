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

test('a real batch: ONE « Je prends » posted before the launches, then the launches one after the other', async () => {
  const world = await startWorld({ forumAnnounce: 'auto' });
  try {
    await world.connectForum();
    const before = topicPosts(world).length;
    const { status, body } = await world.call('POST', 'batches', { ideaKeys: IDEAS, simulate: false });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.launches.map((l) => l.displayName), ['Oral-B', 'Météo Truc', 'Velux']);
    // Posted at once, before any launch step.
    assert.equal(body.forum.status, 'posted', JSON.stringify(body.forum));
    assert.equal(body.forum.count, 3);
    const posts = topicPosts(world).slice(before);
    assert.equal(posts.length, 1);
    assert.match(posts[0].raw, /^Je prends :\n\n- \*\*Oral-B\*\* : .+\n- \*\*Météo Truc\*\* : .+\n- \*\*Velux\*\*.*\n\nDéveloppement en cours, je reviens ici quand elles seront sorties\.\n$/);

    const done = await settleBatch(world, body.id);
    assert.deepEqual(done.launches.map((l) => l.status), ['done', 'done', 'done'], JSON.stringify(done.launches));
    // What comes next (badge « En développement »): not published yet.
    assert.deepEqual(done.launches.map((l) => [l.publish.status, l.release, l.simulate]), Array(3).fill([null, null, false]));
    assert.equal(topicPosts(world).length, before + 1, 'still one message');
    // Launched, not published: the batch is not « Terminé », the release message waits.
    assert.deepEqual(done.progress, { total: 3, published: 0, left: ['Oral-B', 'Météo Truc', 'Velux'], stopped: [], releaseMessage: 'waiting', releaseUrl: null });
    assert.equal(done.launches.filter((l) => l.watchPending).length, 3, 'security alerts still to turn on');
    // Two out of three published: the last one is said, still waiting.
    await world.app.db.update((st) => {
      for (const integ of st.integrations.filter((i) => done.launches.slice(0, 2).some((l) => l.id === i.id))) {
        integ.release = { version: '1.1.0', at: new Date().toISOString() };
        integ.watchManual = { doneAt: new Date().toISOString() };
      }
    });
    const two = (await world.call('GET', `batches/${body.id}`)).body;
    assert.deepEqual([two.progress.published, two.progress.left, two.progress.releaseMessage], [2, ['Velux'], 'waiting']);
    assert.equal(two.launches.filter((l) => l.watchPending).length, 1);
    // All out and announced: « posted », with the message.
    await world.app.db.update((st) => {
      for (const integ of st.integrations.filter((i) => done.launches.some((l) => l.id === i.id))) {
        integ.release = { version: '1.1.0', at: new Date().toISOString() };
        integ.forum = { ...integ.forum, released: { url: 'https://forum/t/1/600', version: '1.1.0' } };
      }
    });
    const all = (await world.call('GET', `batches/${body.id}`)).body;
    assert.deepEqual([all.progress.published, all.progress.releaseMessage, all.progress.releaseUrl], [3, 'posted', 'https://forum/t/1/600']);
    const launches = await Promise.all(done.launches.map(async (l) => (await world.call('GET', `launches/${l.id}`)).body));
    for (const integ of launches) {
      assert.equal(integ.links.forum, body.forum.url);
      assert.equal(integ.batchId, body.id);
      assert.ok(integ.stepList[0].startedAt > body.forum.at, 'launched after the announcement');
      assert.match(integ.stepList.find((st) => st.id === 'forum').message, /Déjà annoncée/);
    }
    // One after the other: each launch starts when the previous one is over.
    for (let i = 1; i < launches.length; i += 1) {
      assert.ok(launches[i].stepList[0].startedAt >= launches[i - 1].stepList.at(-1).finishedAt);
    }
    assert.equal((await world.call('GET', 'forum/batch')).body.reserve.pending.length, 0, 'nothing left to announce');
    assert.equal((await world.call('GET', 'batches')).body[0].id, body.id);
  } finally {
    await world.close();
  }
});

test('automatic mode: an idea taken on the forum stops the batch before anything is posted', async () => {
  const world = await startWorld({
    forumAnnounce: 'auto',
    forum: { posts: [{ topic_id: 10385, post_number: 9, raw: 'Je prends Velux', username: 'bob' }] },
  });
  try {
    await world.connectForum();
    const before = world.forum.posts.length;
    const refused = await world.call('POST', 'batches', { ideaKeys: IDEAS, simulate: false });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /rien n’a été lancé ni annoncé.*Velux/);
    assert.equal(world.forum.posts.length, before);
    assert.deepEqual((await world.call('GET', 'launches')).body, []);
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
  const world = await startWorld({ forumAnnounce: 'auto' });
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
    assert.equal(body.forum.status, 'pending');
    assert.match(body.forum.message, /à poster depuis « Mes intégrations »/);
    const done = await settleBatch(world, body.id);
    const forumStep = (await world.call('GET', `launches/${done.launches[0].id}`)).body.stepList.find((st) => st.id === 'forum');
    assert.equal(forumStep.status, 'warning', 'automatic mode: not announced is visible');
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

test('automatic mode: the « sorties » message of a batch waits until all its integrations are published', async () => {
  const world = await startWorld({ forumAnnounce: 'auto' });
  try {
    await world.connectForum();
    const { body } = await world.call('POST', 'batches', { ideaKeys: IDEAS.slice(0, 2), simulate: false, claude: false });
    const done = await settleBatch(world, body.id);
    const topic = () => world.forum.posts.filter((p) => p.topic_id === 10385);
    assert.equal(topic().length, 1, 'the « Je prends »');
    const publish = async (launch) => {
      const repo = launch.repo;
      world.ghcr.public.add(repo);
      world.github.commitTo(repo, 'main', { 'src/x.js': 'export {}\n' }, 'Work (#2)');
      await world.call('POST', `launches/${launch.id}/publish`);
      await world.settlePublish(launch.id);
      await new Promise((r) => setTimeout(r, 150));
    };
    await publish(done.launches[0]);
    assert.equal(topic().length, 1, 'waits for the other one');
    await publish(done.launches[1]);
    const end = Date.now() + 3000;
    while (topic().length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.equal(topic().length, 2);
    assert.match(topic()[1].raw, /^Les 2 intégrations \(réservées au \[n° 1\]\(.+\)\) sont sorties en v1\.1\.0 🎉\n\n- \*\*Oral-B\*\* : .+ — \[dépôt GitHub\]\(https:\/\/github\.com\/alice\/gladys-oral-b\)\n- \*\*Météo Truc\*\*/);
  } finally {
    await world.close();
  }
});

test('before a batch: each idea checked, close integrations and taken names said, nothing created', async () => {
  const world = await startWorld();
  try {
    const free = (await world.call('POST', 'batches/check', { ideaKeys: IDEAS })).body;
    assert.deepEqual(free.map((r) => [r.name, r.conflicts.length, r.warnings.length]), [['Oral-B', 0, 0], ['Météo Truc', 0, 0], ['Velux', 0, 0]]);

    // Another integration of the same brand in the store: to check, not taken.
    world.store.integrations = [{ store_slug: 'bob/gladys-velux-active', repo_url: 'https://github.com/bob/gladys-velux-active', manifest: { name: 'Velux Active', keywords: [] } }];
    world.app.cache.clear();
    const close = (await world.call('POST', 'batches/check', { ideaKeys: IDEAS })).body.find((r) => r.name === 'Velux');
    assert.equal(close.conflicts.length, 0);
    assert.match(close.warnings[0].text, /^Intégrations proches : Proche de « Velux Active » \(store\)/);
    assert.equal(close.warnings[0].link, 'https://github.com/bob/gladys-velux-active');
    assert.equal(world.github.repos.size, 1, 'nothing created (only the template)');
  } finally {
    await world.close();
  }
});
