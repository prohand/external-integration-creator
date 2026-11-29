// GitHub token and target account per person (Mon compte), the shared ones
// (Réglages) for people who have none.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORM, startWorld } from './world.js';

const BOB_TOKEN = 'ghp_bobPersonalToken0123456789abcdef';

function client(world) {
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
}

async function settle(call, id, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await call('GET', `launches/${id}`);
    if (body.status !== 'running' && body.stepList.every((s) => s.status !== 'todo' || body.status === 'error')) return body;
    if (Date.now() > end) throw new Error(JSON.stringify(body.stepList.map((s) => [s.id, s.status])));
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function setup() {
  const world = await startWorld({ env: { NO_PASSWORD: '', APP_PASSWORD: 'a-long-enough-pass' } });
  world.github.tokens[BOB_TOKEN] = 'bob';
  await world.app.db.update((s) => {
    s.security = { requireMfa: false };
  });
  const admin = client(world);
  await admin('POST', 'auth/login', { username: 'admin', password: 'a-long-enough-pass' });
  await admin('POST', 'users', { username: 'bob', role: 'member', password: 'temporary-password-1' });
  const bob = client(world);
  await bob('POST', 'auth/login', { username: 'bob', password: 'temporary-password-1' });
  await bob('POST', 'account/password', { current: 'temporary-password-1', password: 'a fresh secret phrase' });
  return { world, admin, bob };
}

test('my own GitHub token and target account, else the shared ones', async () => {
  const { world, admin, bob } = await setup();
  try {
    // Nothing personal yet: the shared token (alice's).
    assert.equal((await bob('GET', 'status')).body.githubTokenSource, 'shared');
    assert.equal((await bob('GET', 'status')).body.owner, 'alice');
    assert.equal((await bob('GET', 'account')).body.sharedGithubToken, true);

    assert.equal((await bob('PUT', 'account/github', { token: 'not-a-token' })).status, 400);
    assert.equal((await bob('PUT', 'account/github', { owner: 'bad owner!' })).status, 400);
    const saved = await bob('PUT', 'account/github', { token: BOB_TOKEN });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.githubTokenHint, 'ghp_…cdef');
    assert.equal(JSON.stringify(saved.body).includes(BOB_TOKEN), false, 'never sent back');

    let status = (await bob('GET', 'status')).body;
    assert.equal(status.githubTokenSource, 'personal');
    assert.equal(status.owner, 'bob', 'owner of his own token');
    assert.equal((await admin('GET', 'status')).body.owner, 'alice', 'others keep the shared one');
    assert.equal((await bob('POST', 'github/check', {})).body.login, 'bob');
    assert.equal((await bob('POST', 'github/check', { target: 'shared' })).body.login, 'alice');

    // A real launch by bob: created and set up with bob's token, in his account.
    const { body } = await bob('POST', 'launches', { ...FORM, simulate: false });
    const done = await settle(bob, body.id);
    assert.equal(done.status, 'done', JSON.stringify(done.stepList.map((s) => [s.id, s.status, s.message])));
    assert.equal(done.owner, 'bob');
    assert.equal(done.githubTokenSource, 'personal');
    const writes = world.github.authors.filter((w) => w.path.includes('gladys-oral-b') || w.path.endsWith('/generate'));
    assert.ok(writes.length > 5);
    assert.deepEqual([...new Set(writes.map((w) => w.login))], ['bob'], 'every write with bob’s token');

    // A personal target account, then back to the shared token.
    await bob('PUT', 'account/github', { owner: 'bob-org' });
    assert.equal((await bob('GET', 'status')).body.owner, 'bob-org');
    await bob('PUT', 'account/github', { token: null, owner: '' });
    status = (await bob('GET', 'status')).body;
    assert.equal(status.githubTokenSource, 'shared');
    assert.equal(status.owner, 'alice');
    const audit = await admin('GET', 'users/audit');
    assert.ok(audit.body.entries.some((e) => e.action === 'Jeton GitHub personnel enregistré'));
  } finally {
    await world.close();
  }
});

test('the account of the token is kept across a restart: GitHub limit reached, « En collaboration » still right', async () => {
  const { createApp } = await import('../src/app.js');
  const world = await startWorld();
  let again = null;
  try {
    assert.equal((await world.call('GET', 'status')).body.owner, 'alice');
    const saved = world.app.db.read().githubLogins.shared;
    assert.equal(saved.login, 'alice');
    assert.ok(!JSON.stringify(saved).includes('test-token'), 'a fingerprint, never the token');

    // Restart (update of the app) while every GitHub call is refused.
    world.github.rateLimited = () => true;
    again = createApp({ config: world.app.config, db: world.app.db });
    await again.auth.init();
    await new Promise((resolve) => again.server.listen(0, '127.0.0.1', resolve));
    const res = await fetch(`http://127.0.0.1:${again.server.address().port}/api/status`);
    assert.equal((await res.json()).owner, 'alice');

    // Another token (fingerprint different): the saved account is not taken for it.
    await world.app.db.update((s) => {
      s.githubLogins.shared.token = 'another-token-fingerprint';
    });
    const other = createApp({ config: world.app.config, db: world.app.db });
    await other.auth.init();
    await new Promise((resolve) => other.server.listen(0, '127.0.0.1', resolve));
    const res2 = await fetch(`http://127.0.0.1:${other.server.address().port}/api/status`);
    assert.equal((await res2.json()).owner, null, 'not read, not guessed');
    other.server.closeAllConnections();
    await new Promise((resolve) => other.server.close(resolve));
  } finally {
    world.github.rateLimited = null;
    if (again) {
      again.server.closeAllConnections();
      await new Promise((resolve) => again.server.close(resolve));
    }
    await world.close();
  }
});
