import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub } from '../src/github.js';
import { acceptInvitation } from '../src/live/import.js';
import { startFakeGitHub } from './fakes/github.js';
import { startWorld } from './world.js';

const noWait = { sleep: async () => {} };

async function withInvitation(fn) {
  const fake = await startFakeGitHub();
  try {
    fake.addRepo('carol/gladys-garden', { 'README.md': '# garden\n' });
    fake.invitations.push({ id: 7, full: 'carol/gladys-garden', inviter: 'carol', permissions: 'write' });
    const gh = new GitHub({ apiUrl: fake.url, token: 'test-token' });
    await fn(fake, gh);
  } finally {
    await fake.close();
  }
}

test('an invitation accept is tried again after a GitHub 502', async () => {
  await withInvitation(async (fake, gh) => {
    fake.inviteFailures.push({ status: 502 });
    const waits = [];
    await acceptInvitation(gh, 7, { sleep: async (s) => waits.push(s) });
    assert.deepEqual(waits, [3]);
    assert.equal(fake.invitations.length, 0);
  });
});

test('a 404 after a 502 means GitHub had accepted the invitation', async () => {
  await withInvitation(async (fake, gh) => {
    fake.inviteFailures.push({ status: 502, accept: true });
    await acceptInvitation(gh, 7, noWait);
    assert.equal(fake.invitations.length, 0);
  });
});

test('a secondary rate limit waits for the time GitHub gives', async () => {
  await withInvitation(async (fake, gh) => {
    fake.inviteFailures.push({ status: 403, headers: { 'retry-after': '10' }, message: 'You have exceeded a secondary rate limit.' });
    // Waited by the GitHub client itself (every call, not only the invitations), then sent again.
    const waits = [];
    gh.sleep = async (ms) => waits.push(Math.round(ms / 1000));
    const calls = fake.calls;
    await acceptInvitation(gh, 7, noWait);
    assert.deepEqual(waits, [10]);
    assert.equal(fake.calls, calls + 2);
    assert.equal(fake.invitations.length, 0);
  });
});

test('a long secondary rate limit is not waited for: the error says when to try again', async () => {
  await withInvitation(async (fake, gh) => {
    fake.inviteFailures.push({ status: 403, headers: { 'retry-after': '60' }, message: 'You have exceeded a secondary rate limit.' });
    let tries = 0;
    await assert.rejects(acceptInvitation(gh, 7, { sleep: async () => { tries += 1; } }), /réessayez dans 60 s/);
    assert.equal(tries, 0);
  });
});

test('GitHub still failing after the new tries: the error is clear', async () => {
  await withInvitation(async (fake, gh) => {
    fake.inviteFailures.push({ status: 502 }, { status: 503 }, { status: 502 });
    await assert.rejects(acceptInvitation(gh, 7, noWait), /GitHub a répondu 502/);
  });
});

test('a definitive error (not found) is not tried again', async () => {
  await withInvitation(async (fake, gh) => {
    let tries = 0;
    await assert.rejects(acceptInvitation(gh, 999, { sleep: async () => { tries += 1; } }), /404/);
    assert.equal(tries, 0);
  });
});

test('a fine-grained token refused on accept: the message says a classic token is needed', async () => {
  const token = `github_pat_${'a'.repeat(40)}`;
  const world = await startWorld({ githubToken: token });
  try {
    world.github.tokens[token] = 'alice';
    world.github.addRepo('carol/gladys-garden', { 'README.md': '# garden\n' });
    world.github.invitations.push({ id: 7, full: 'carol/gladys-garden', inviter: 'carol', permissions: 'write' });
    world.github.inviteFailures.push({ status: 403, message: 'Resource not accessible by personal access token' });
    const { status, body } = await world.call('POST', 'import/invitations/7/accept');
    assert.equal(status, 400);
    assert.match(body.error, /jeton classique \(ghp_…\) avec le scope repo/);
  } finally {
    await world.close();
  }
});
