// "Générer mon jeton": `claude setup-token` run on the server, through a
// pseudo-terminal (util-linux `script`). A fake command stands in for Claude Code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asksForCode, findSignInUrl, findToken, plainText } from '../src/claude-setup.js';
import { startApp } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fakes/claude-cli.js', import.meta.url));
let hasScript = false;
try {
  hasScript = /util-linux/.test(execFileSync('script', ['--version'], { encoding: 'utf8' }));
} catch {
  hasScript = false;
}

const steps = ({ installOk = true } = {}) => ({
  install: () => ({ file: process.execPath, args: ['-e', `process.exit(${installOk ? 0 : 3})`] }),
  command: () => ({ file: 'script', args: ['-q', '-f', '-c', `exec '${process.execPath}' '${FAKE}' setup-token`, '/dev/null'] }),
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

async function until(call, test, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await call('GET', 'claude-token/generate');
    if (test(body)) return body;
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
  const leftovers = async () => readdir(join(app.config.dataDir, 'claude-setup')).catch(() => []);
  return { app, admin, leftovers };
}

test('terminal output: sign-in link, code prompt and token are found', () => {
  const raw =
    '\x1b]8;id=a;https://claude.ai/oauth/authorize?Abc\x07\x1b[2mhttps://claude.ai/oauth/authorize?Abc\x1b[22m\x1b]8;;\x07\r\n' +
    '\x1b[2GPaste\x1b[8Gcode\x1b[13Ghere';
  assert.equal(findSignInUrl(raw), 'https://claude.ai/oauth/authorize?Abc');
  assert.equal(asksForCode(raw), true);
  assert.equal(findSignInUrl('\x1b]8;;https://evil.example/claude.ai\x07 see https://evil.example/x'), null, 'Anthropic links only');
  assert.equal(findToken('token: \x1b[1msk-ant-oat01-abcDEF_123-4567890123456789\x1b[22m\r\n'), 'sk-ant-oat01-abcDEF_123-4567890123456789');
  assert.equal(plainText('\x1b[31mred\x1b[39m'), ' red ');
  // The output arrives in pieces: half a token is not a token.
  assert.equal(findToken('sk-ant-oat01-abcDEF_123-4567890123456789'), null);
  assert.equal(findToken('sk-ant-oat01-abcDEF_123-4567890123456789\r\n'), 'sk-ant-oat01-abcDEF_123-4567890123456789');
});

test('generate my token: sign-in link, code, token saved, folder deleted', { skip: !hasScript && 'util-linux script missing' }, async () => {
  const { app, admin, leftovers } = await setup();
  try {
    const started = await admin('POST', 'claude-token/generate', { target: 'personal' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const waiting = await until(admin, (b) => b.state !== 'installing' && b.state !== 'starting');
    assert.equal(waiting.state, 'waiting_code', JSON.stringify(waiting));
    assert.equal(waiting.url, 'https://claude.ai/oauth/authorize?FakeShortId123');
    assert.equal((await leftovers()).length, 1, 'downloaded into DATA_DIR/claude-setup');

    assert.equal((await admin('POST', 'claude-token/generate/code', { code: 'bad code' })).status, 400, 'no spaces');
    const sent = await admin('POST', 'claude-token/generate/code', { code: 'good-code#123' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const done = await until(admin, (b) => b.state === 'done' || b.state === 'error');
    assert.equal(done.state, 'done', JSON.stringify(done));

    const account = await admin('GET', 'account');
    assert.equal(account.body.claudeTokenSet, true);
    assert.equal(JSON.stringify(account.body).includes('FAKE_token'), false, 'never sent back');
    assert.equal((await admin('GET', 'status')).body.claudeTokenSource, 'personal');
    await app.claudeSetup.job.removed;
    assert.deepEqual(await leftovers(), [], 'folder deleted');
    const audit = await admin('GET', 'users/audit');
    assert.ok(audit.body.entries.some((e) => e.action === 'Jeton Claude personnel généré'));
  } finally {
    await app.close();
  }
});

test('wrong code, cancel, failed download: error shown, folder deleted', { skip: !hasScript && 'util-linux script missing' }, async () => {
  const { app, admin, leftovers } = await setup();
  try {
    await admin('POST', 'claude-token/generate', { target: 'personal' });
    await until(admin, (b) => b.state === 'waiting_code');
    await admin('POST', 'claude-token/generate/code', { code: 'wrong-code-1' });
    const failed = await until(admin, (b) => b.state === 'error');
    assert.match(failed.error, /Code refusé par Claude \(That code wasn't accepted/);
    await app.claudeSetup.job.removed;
    assert.deepEqual(await leftovers(), []);

    await admin('POST', 'claude-token/generate', { target: 'personal' });
    await until(admin, (b) => b.state === 'waiting_code');
    const cancelled = await admin('POST', 'claude-token/generate/cancel');
    assert.equal(cancelled.body.state, 'cancelled');
    await app.claudeSetup.job.removed;
    assert.deepEqual(await leftovers(), []);
    assert.equal((await admin('GET', 'account')).body.claudeTokenSet, false);
  } finally {
    await app.close();
  }
  const broken = await setup({ installOk: false });
  try {
    await broken.admin('POST', 'claude-token/generate', { target: 'personal' });
    const failed = await until(broken.admin, (b) => b.state === 'error');
    assert.match(failed.error, /Téléchargement de Claude Code impossible/);
  } finally {
    await broken.app.close();
  }
});

test('accounts on: no common token generated; one generation at a time', { skip: !hasScript && 'util-linux script missing' }, async () => {
  const { app, admin } = await setup();
  try {
    await admin('POST', 'users', { username: 'bob', role: 'member', password: 'temporary-password-1' });
    const bob = client(app);
    await bob('POST', 'auth/login', { username: 'bob', password: 'temporary-password-1' });
    await bob('POST', 'account/password', { current: 'temporary-password-1', password: 'a fresh secret phrase' });
    assert.equal((await bob('POST', 'claude-token/generate', { target: 'shared' })).status, 403);

    const common = await admin('POST', 'claude-token/generate', { target: 'shared' });
    assert.equal(common.status, 409);
    assert.match(common.body.error, /Plus de jeton Claude commun/);

    await admin('POST', 'claude-token/generate', { target: 'personal' });
    assert.equal((await bob('POST', 'claude-token/generate', { target: 'personal' })).status, 409, 'one at a time');
    assert.equal((await bob('GET', 'claude-token/generate')).body.busy, true);
    await until(admin, (b) => b.state === 'waiting_code');
    await admin('POST', 'claude-token/generate/code', { code: 'good-code#123' });
    await until(admin, (b) => b.state === 'done');
    assert.equal((await admin('GET', 'settings')).body.claudeTokenSet, false, 'never saved as a common token');
    assert.equal((await admin('GET', 'status')).body.claudeTokenSource, 'personal');
    assert.equal((await bob('GET', 'status')).body.claudeTokenSource, null, 'the token of one person is not used by another');
  } finally {
    await app.close();
  }
});
