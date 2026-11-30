// « Tester le jeton Claude »: the official Claude Code (`claude -p`) runs on the
// server with the saved token. A fake command stands in for Claude Code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseResult } from '../src/claude-check.js';
import { startApp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fakes/claude-cli.js', import.meta.url));
const GOOD = 'sk-ant-oat01-GOOD_token-0123456789abcdef';
const BAD = 'sk-ant-oat01-BAD_token-0123456789abcdef';

const steps = ({ installOk = true, installMs = 0 } = {}) => ({
  install: () => ({ file: process.execPath, args: ['-e', `setTimeout(() => process.exit(${installOk ? 0 : 3}), ${installMs})`] }),
  command: () => ({ file: process.execPath, args: ['-e', 'setTimeout(() => {}, 20000)'] }),
  check: () => ({ file: process.execPath, args: [FAKE, '-p', 'Réponds seulement : OK', '--output-format', 'json'] }),
});

function client(app) {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(`${app.base}/api/${path}`, {
      method,
      headers: { 'x-requested-with': 'integration-studio', 'content-type': 'application/json', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json() };
  };
}

async function until(call, check, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await call('GET', 'claude-token/test');
    if (check(body)) return body;
    if (Date.now() > end) throw new Error(`state: ${JSON.stringify(body)}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function setup(options) {
  const app = await startApp({ NO_PASSWORD: '', APP_PASSWORD: 'a-long-enough-pass' }, { claudeSteps: steps(options) });
  await app.db.update((s) => {
    s.security = { requireMfa: false };
  });
  const admin = client(app);
  await admin('POST', 'auth/login', { username: 'admin', password: 'a-long-enough-pass' });
  const leftovers = async () => readdir(join(app.config.dataDir, 'claude-check')).catch(() => []);
  return { app, admin, leftovers };
}

test('parseResult: the JSON result line of `claude -p`', () => {
  assert.equal(parseResult('noise\n{"type":"result","is_error":false,"result":"OK"}\n').result, 'OK');
  assert.equal(parseResult('{"not":"it"}\n'), null);
  assert.equal(parseResult('nothing'), null);
});

test('test my token: good token works, folder deleted, token never sent back', async () => {
  const { app, admin, leftovers } = await setup();
  try {
    assert.equal((await admin('POST', 'claude-token/test', { target: 'personal' })).status, 400, 'no token yet');
    await admin('PUT', 'account/claude-token', { token: GOOD });
    const started = await admin('POST', 'claude-token/test', { target: 'personal' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const done = await until(admin, (b) => b.state === 'done' || b.state === 'error');
    assert.equal(done.state, 'done', JSON.stringify(done));
    assert.match(done.message, /Le jeton fonctionne.*OK/);
    assert.equal(JSON.stringify(done).includes('GOOD_token'), false, 'never sent back');
    await app.claudeCheck.job.removed;
    assert.deepEqual(await leftovers(), [], 'folder deleted');
    assert.equal(app.claudeCheck.job.token, null, 'token forgotten');
    const audit = await admin('GET', 'users/audit');
    assert.ok(audit.body.entries.some((e) => e.action === 'Jeton Claude personnel testé'));
  } finally {
    await app.close();
  }
});

test('test my token: refused token, failed download, cancel', async () => {
  const { app, admin, leftovers } = await setup();
  try {
    await admin('PUT', 'account/claude-token', { token: BAD });
    await admin('POST', 'claude-token/test', { target: 'personal' });
    const failed = await until(admin, (b) => b.state === 'error');
    assert.match(failed.error, /Jeton refusé par Claude/);
    assert.equal(failed.error.includes('BAD_token'), false);
    await app.claudeCheck.job.removed;
    assert.deepEqual(await leftovers(), []);
  } finally {
    await app.close();
  }

  const broken = await setup({ installOk: false });
  try {
    await broken.admin('PUT', 'account/claude-token', { token: GOOD });
    await broken.admin('POST', 'claude-token/test', { target: 'personal' });
    const failed = await until(broken.admin, (b) => b.state === 'error');
    assert.match(failed.error, /Téléchargement de Claude Code impossible/);
  } finally {
    await broken.app.close();
  }

  const slow = await setup({ installMs: 5000 });
  try {
    await slow.admin('PUT', 'account/claude-token', { token: GOOD });
    await slow.admin('POST', 'claude-token/test', { target: 'personal' });
    const cancelled = await slow.admin('POST', 'claude-token/test/cancel');
    assert.equal(cancelled.body.state, 'cancelled');
    await slow.app.claudeCheck.job.removed;
    assert.deepEqual(await slow.leftovers(), []);
  } finally {
    await slow.app.close();
  }
});

test('accounts on: no common token to test; one test at a time, not during a generation', async () => {
  const { app, admin } = await setup({ installMs: 1500 });
  try {
    await admin('POST', 'users', { username: 'bob', role: 'member', password: 'temporary-password-1' });
    const bob = client(app);
    await bob('POST', 'auth/login', { username: 'bob', password: 'temporary-password-1' });
    await bob('POST', 'account/password', { current: 'temporary-password-1', password: 'a fresh secret phrase' });
    assert.equal((await bob('POST', 'claude-token/test', { target: 'shared' })).status, 403);
    const common = await admin('POST', 'claude-token/test', { target: 'shared' });
    assert.equal(common.status, 409);
    assert.match(common.body.error, /Plus de jeton Claude commun/);

    await admin('PUT', 'account/claude-token', { token: GOOD });
    assert.equal((await admin('POST', 'claude-token/test', { target: 'personal' })).status, 200);
    await bob('PUT', 'account/claude-token', { token: GOOD });
    assert.equal((await bob('POST', 'claude-token/test', { target: 'personal' })).status, 409, 'one at a time');
    assert.equal((await bob('GET', 'claude-token/test')).body.busy, true);
    assert.equal((await bob('POST', 'claude-token/generate', { target: 'personal' })).status, 409, 'no generation meanwhile');
    const done = await until(admin, (b) => b.state === 'done' || b.state === 'error');
    assert.equal(done.state, 'done', JSON.stringify(done));

    await admin('POST', 'claude-token/generate', { target: 'personal' });
    assert.equal((await admin('POST', 'claude-token/test', { target: 'personal' })).status, 409, 'no test during a generation');
  } finally {
    await app.close();
  }
});

test('a pasted value that is not a Claude token is refused, with the reason; the saved one is recognizable', async () => {
  const { app, admin } = await setup();
  try {
    const code = await admin('PUT', 'account/claude-token', { token: 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789#state-1234567890' });
    assert.equal(code.status, 400);
    assert.match(code.body.error, /code affiché après la connexion/);
    const other = await admin('PUT', 'settings', { claudeToken: 'just-some-random-text-1234567890' });
    assert.equal(other.status, 400);
    assert.match(other.body.error, /Plus de jeton Claude commun/, 'accounts on: no common Claude token');

    await admin('PUT', 'account/claude-token', { token: GOOD });
    const account = (await admin('GET', 'account')).body;
    assert.equal(account.claudeTokenHint, 'sk-ant-oat01-…cdef');
    assert.equal(account.claudeTokenBadFormat, false);

    // A value saved before this check existed is flagged.
    await app.auth.updateUser(account.user?.id ?? (await admin('GET', 'auth/me')).body.user.id, (u) => {
      u.claudeToken = 'old-code#saved-before-the-check-123456';
    });
    const flagged = (await admin('GET', 'account')).body;
    assert.equal(flagged.claudeTokenBadFormat, true);
    assert.match(flagged.claudeTokenHint, /format inconnu/);
  } finally {
    await app.close();
  }
});
