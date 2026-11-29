import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finishUserApiKey, integrationNameFromTitle, startUserApiKey } from '../src/sources/forum.js';
import { FORM, startWorld } from './world.js';

test('connecting the forum: open, approve, paste the code (OAEP)', async () => {
  const world = await startWorld();
  try {
    const { body: start } = await world.call('POST', 'forum/connect');
    const url = new URL(start.url);
    assert.equal(url.origin + url.pathname, `${world.forum.url}/user-api-key/new`);
    assert.equal(url.searchParams.get('application_name'), 'External Integration Creator');
    assert.equal(url.searchParams.get('scopes'), 'read,write');
    assert.equal(url.searchParams.get('padding'), 'oaep');
    assert.equal(url.searchParams.get('auth_redirect'), null, 'no callback: nothing exposed on the Internet');
    assert.match(url.searchParams.get('public_key'), /^-----BEGIN PUBLIC KEY-----/);
    assert.equal((await world.call('GET', 'forum/account')).body.pending, true);

    const code = world.forum.approve(start.url);
    const { status, body } = await world.call('POST', 'forum/complete', { payload: code });
    assert.equal(status, 200, JSON.stringify(body));
    assert.match(body.topicUrl, /\/t\/10385$/, 'link to the community topic');
    assert.deepEqual({ ...body, topicUrl: undefined }, { connected: true, username: 'alice', pending: false, topicUrl: undefined });
    assert.ok(!JSON.stringify(body).includes(world.forum.keys.keys().next().value), 'the key is never sent back');
    assert.equal((await world.call('GET', 'status')).body.forumReady, true);

    // A pasted code cannot be replayed once the connection is done.
    assert.equal((await world.call('POST', 'forum/complete', { payload: code })).status, 409);

    // Disconnecting revokes the key on the forum.
    const off = await world.call('POST', 'forum/disconnect');
    assert.equal(off.body.connected, false);
    assert.equal(world.forum.keys.size, 0);
  } finally {
    await world.close();
  }
});

test('the code of an older forum (PKCS#1 padding) is read too', async () => {
  const world = await startWorld();
  try {
    const { status, body } = await world.connectForum({ padding: 'pkcs1' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.connected, true);
  } finally {
    await world.close();
  }
});

test('a wrong or truncated code is refused clearly', () => {
  const first = startUserApiKey({ forumUrl: 'https://forum.test' });
  const second = startUserApiKey({ forumUrl: 'https://forum.test' });
  assert.throws(() => finishUserApiKey(first.pending, 'abc'), /Code incomplet/);
  // Encrypted for another request: other key pair.
  const params = new URL(second.url).searchParams;
  const other = Buffer.alloc(256, 7).toString('base64');
  assert.throws(() => finishUserApiKey(first.pending, other), /Code illisible|Code refusé/);
  assert.ok(params.get('nonce'));
});

/** A real (not simulated) launch waiting for its forum announcement. */
async function queueReal(world, name) {
  await world.app.db.update((state) => {
    state.integrations.push({
      id: `id-${name}`,
      createdAt: new Date().toISOString(),
      simulate: false,
      owner: 'alice',
      repoName: `gladys-${name.toLowerCase()}`,
      displayName: name,
      description: { fr: `${name} dans Gladys, en local.` },
      links: {},
      steps: {},
      forum: { queuedAt: new Date().toISOString() },
    });
  });
}

test('launches are announced together in one "Je prends" reply of the topic', async () => {
  const world = await startWorld();
  try {
    await queueReal(world, 'Velux');
    await queueReal(world, 'Oral-B');
    const batch = (await world.call('GET', 'forum/batch')).body;
    assert.deepEqual(batch.reserve.pending.map((p) => p.displayName), ['Velux', 'Oral-B']);
    assert.equal(
      batch.reserve.message,
      'Je prends :\n\n- **Velux** : Velux dans Gladys, en local\n- **Oral-B** : Oral-B dans Gladys, en local\n\nDéveloppement en cours, je reviens ici quand elles seront sorties.\n',
    );
    assert.equal(batch.topicUrl, `${world.forum.url}/t/10385`);
    assert.equal(batch.connected, false);

    const ids = batch.reserve.pending.map((p) => p.id);
    const refused = await world.call('POST', 'forum/batch', { ids, raw: batch.reserve.message });
    assert.equal(refused.status, 400, 'the forum account must be connected');

    await world.connectForum();
    const edited = `${batch.reserve.message}\nMerci !`;
    const posted = await world.call('POST', 'forum/batch', { ids: [ids[0]], raw: edited });
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    assert.equal(posted.body.postNumber, 1);
    assert.equal(posted.body.url, `${world.forum.url}/t/integrations-candidates/10385/1`);
    assert.deepEqual(world.forum.posts.map((p) => [p.topic_id, p.raw]), [[10385, edited]]);
    assert.equal(world.forum.topics.length, 0, 'no topic per integration');

    // Only the remaining one is still waiting.
    const after = (await world.call('GET', 'forum/batch')).body;
    assert.deepEqual(after.reserve.pending.map((p) => p.displayName), ['Oral-B']);
    const velux = (await world.call('GET', 'launches/id-Velux')).body;
    assert.equal(velux.forum.announced.postNumber, 1);
    assert.equal(velux.links.forum, posted.body.url);
  } finally {
    await world.close();
  }
});

test('in DRY_RUN the batch is not posted', async () => {
  const world = await startWorld({ env: { DRY_RUN: 'true' } });
  try {
    await queueReal(world, 'Velux');
    await world.connectForum();
    const { body } = await world.call('POST', 'forum/batch', { ids: ['id-Velux'], raw: 'Je prends : Velux' });
    assert.equal(body.simulated, true);
    assert.equal(world.forum.posts.length, 0);
  } finally {
    await world.close();
  }
});

test('the name check reads the community topic: a mention is a note', async () => {
  const world = await startWorld({
    forum: {
      posts: [
        { topic_id: 10385, post_number: 1, raw: 'Liste : Oral-B, Velux…', username: 'pierre-gilles', created_at: '2026-07-27T00:00:00Z' },
        { topic_id: 10385, post_number: 554, raw: 'Quelqu’un a testé Oral-B ?', username: 'bob', created_at: '2026-11-27T10:00:00Z' },
      ],
    },
  });
  try {
    const report = (await world.call('GET', 'check-name?displayName=Oral-B&repoName=gladys-oral-b')).body;
    const forum = report.checks.find((c) => c.source === 'forum');
    assert.equal(forum.ok, true);
    assert.match(forum.message, /citée 1 fois/);
    assert.equal(forum.notes.length, 1, 'the first post (the list) is ignored');
    assert.match(forum.notes[0].text, /n° 554 par bob \(2026-11-27\)/);
    assert.equal(forum.notes[0].link, `${world.forum.url}/t/10385/554`);
    assert.equal(report.mentions, 1);

    // The launch goes on, with a warning on the name check.
    const { body } = await world.call('POST', 'launches', { ...FORM });
    const done = await world.settle(body.id);
    const first = done.stepList[0];
    assert.equal(first.status, 'warning');
    assert.match(first.message, /cité dans le sujet des intégrations/);
    assert.equal(done.stepList.at(-1).status, 'done');
  } finally {
    await world.close();
  }
});

test('the name check reads the community topic: « Je prends » takes the name', async () => {
  const world = await startWorld({
    forum: {
      posts: [
        { topic_id: 10385, post_number: 1, raw: 'Je prends ce que vous voulez : Oral-B, Velux…', username: 'pierre-gilles' },
        { topic_id: 10385, post_number: 554, raw: 'Je prends :\n\n- Oral-B : brosses à dents\n- Velux', username: 'bob', created_at: '2026-11-27T10:00:00Z' },
      ],
    },
  });
  try {
    const report = (await world.call('GET', 'check-name?displayName=Oral-B&repoName=gladys-oral-b')).body;
    const forum = report.checks.find((c) => c.source === 'forum');
    assert.equal(forum.ok, false);
    assert.match(forum.message, /Réservée dans le sujet du forum : « Oral-B » par bob au n° 554 \(2026-11-27\)/);
    assert.equal(forum.link, `${world.forum.url}/t/10385/554`);
    assert.equal(report.free, false);

    // The launch stops at the first step.
    const { body } = await world.call('POST', 'launches', { ...FORM });
    const done = await world.settle(body.id);
    assert.equal(done.stepList[0].status, 'error');
    assert.match(done.stepList[0].message, /Nom déjà pris.*Réservée dans le sujet du forum/);

  } finally {
    await world.close();
  }
});

test('my own « Je prends » does not block me; the topic link can be changed', async () => {
  const world = await startWorld({
    forum: {
      posts: [{ topic_id: 777, post_number: 12, raw: 'Je prends Oral-B', username: 'alice' }],
    },
  });
  try {
    assert.equal((await world.call('PUT', 'settings', { forumTopic: 'pas un lien' })).status, 400);
    const saved = await world.call('PUT', 'settings', { forumTopic: 'https://community.gladysassistant.com/t/mon-sujet/777/3' });
    assert.equal(saved.body.forumTopic, 777);
    assert.match((await world.call('GET', 'status')).body.forumTopicUrl, /\/t\/777$/);
    assert.match((await world.call('GET', 'forum/account')).body.topicUrl, /\/t\/777$/);

    // Not connected: alice's claim counts as someone else's.
    let forum = (await world.call('GET', 'check-name?displayName=Oral-B&repoName=gladys-oral-b')).body.checks.find((c) => c.source === 'forum');
    assert.equal(forum.ok, false);

    await world.connectForum(); // forum account « alice »
    forum = (await world.call('GET', 'check-name?displayName=Oral-B&repoName=gladys-oral-b')).body.checks.find((c) => c.source === 'forum');
    assert.equal(forum.ok, true);
    assert.match(forum.message, /Réservée par vous dans le sujet du forum \(n° 12\)/);
  } finally {
    await world.close();
  }
});

test('forum titles are recognized', () => {
  assert.equal(integrationNameFromTitle('Intégration externe - Oral-B'), 'Oral-B');
  assert.equal(integrationNameFromTitle('Integration externe : Velux'), 'Velux');
  assert.equal(integrationNameFromTitle('Autre sujet'), null);
});

test('with accounts, the forum account is personal; the old shared one goes to the first administrator', async () => {
  const world = await startWorld({ env: { NO_PASSWORD: '', APP_PASSWORD: 'a-long-enough-pass' } });
  const session = () => {
    let cookie = '';
    return async (method, path, body) => {
      const res = await fetch(`${world.app.base}/api/${path}`, {
        method,
        headers: { 'x-requested-with': 'integration-creator', 'content-type': 'application/json', cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, body: await res.json() };
    };
  };
  try {
    // An instance of 0.6 had one forum account for everybody.
    await world.app.db.update((s) => {
      s.security = { requireMfa: false };
      s.secrets.forumUserApiKey = 'legacy-forum-key-123';
      s.secrets.forumClientId = 'eic-legacy';
      s.settings.forumUsername = 'proprietaire';
    });
    await world.app.auth.init();
    const state = world.app.db.read();
    assert.equal(state.secrets.forumUserApiKey, undefined, 'no longer shared');
    assert.equal(state.users[0].forum.username, 'proprietaire');

    const admin = session();
    await admin('POST', 'auth/login', { username: 'admin', password: 'a-long-enough-pass' });
    const { topicUrl, ...account } = (await admin('GET', 'forum/account')).body;
    assert.ok(topicUrl);
    assert.deepEqual(account, { connected: true, username: 'proprietaire', pending: false });

    // A member connects their own forum account, without admin rights.
    await admin('POST', 'users', { username: 'bob', role: 'member', password: 'temporary-password-1' });
    const bob = session();
    await bob('POST', 'auth/login', { username: 'bob', password: 'temporary-password-1' });
    await bob('POST', 'account/password', { current: 'temporary-password-1', password: 'a fresh secret phrase' });
    assert.equal((await bob('GET', 'forum/account')).body.connected, false);
    assert.equal((await bob('GET', 'forum/batch')).body.connected, false);
    const { body: start } = await bob('POST', 'forum/connect');
    const done = await bob('POST', 'forum/complete', { payload: world.forum.approve(start.url, { as: 'bob-forum' }) });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.username, 'bob-forum');
    assert.equal((await bob('GET', 'forum/batch')).body.forumUsername, 'bob-forum');
    assert.equal((await admin('GET', 'forum/account')).body.username, 'proprietaire', 'each their own');
    assert.equal('forumConnected' in (await admin('GET', 'settings')).body, false, 'not a shared setting any more');
  } finally {
    await world.close();
  }
});

test('a 4th reply in a row is refused by the forum: the message is added to my last reply', async () => {
  const world = await startWorld({ forumAnnounce: 'auto' });
  try {
    await world.connectForum(); // alice
    world.forum.maxConsecutive = 3;
    for (const n of [2, 3, 4]) world.forum.posts.push({ topic_id: 10385, post_number: n, raw: `Message ${n}`, username: 'alice' });
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    const done = await world.settle(body.id);
    assert.equal(done.status, 'done', JSON.stringify(done.stepList.map((s) => [s.id, s.status, s.message])));
    const topic = world.forum.posts.filter((p) => p.topic_id === 10385);
    assert.equal(topic.length, 3, 'no new reply');
    assert.equal(world.forum.edits, 1);
    const last = topic.find((p) => p.post_number === 4);
    assert.match(last.raw, /^Message 4\n\n---\n\nJe prends :\n\n- \*\*Oral-B\*\*/);
    assert.equal(done.forum.announced.postNumber, 4);
    assert.equal(done.forum.announced.edited, true);
    assert.match(done.stepList.find((s) => s.id === 'forum').message, /Déjà annoncée/);
  } finally {
    await world.close();
  }
});

test('a 4th reply in a row, after someone else’s last post: nothing to edit, the message waits', async () => {
  const world = await startWorld({ forumAnnounce: 'auto' });
  try {
    await world.connectForum();
    world.forum.posts.push({ topic_id: 10385, post_number: 2, raw: 'Mon message', username: 'alice' });
    world.forum.posts.push({ topic_id: 10385, post_number: 3, raw: 'Autre', username: 'bob' });
    world.forum.refuseConsecutive = true; // the forum refuses, but the last post is bob's
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    const done = await world.settle(body.id);
    assert.equal(done.stepList.find((s) => s.id === 'forum').status, 'warning');
    assert.equal(world.forum.edits ?? 0, 0, 'someone else’s post is never edited');
  } finally {
    await world.close();
  }
});
