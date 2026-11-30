import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORM, startWorld } from './world.js';
import { claudeSubscriptions, subscriptionOf } from '../src/claude-subscriptions.js';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
const integ = (o) => ({ repoCreated: true, claude: true, claudeTokenSource: 'personal', launchedBy: { id: 'u1', username: 'alice' }, displayName: 'X', ...o });

test('Claude subscriptions: whose token, the shared one otherwise', () => {
  assert.equal(subscriptionOf(integ({})), 'user:u1');
  assert.equal(subscriptionOf(integ({ claudeTokenBy: { id: 'u2', username: 'bob' } })), 'user:u2', '« Jeton Claude » sent by someone else');
  assert.equal(subscriptionOf(integ({ claudeTokenSource: 'shared' })), 'shared');
});

test('Claude subscriptions: limit reached, at work, queue, from what the loops saw', () => {
  const subs = claudeSubscriptions([
    // First development stopped by the limit, Claude said when it starts again.
    integ({ displayName: 'Oral-B', autopilot: { limitResetAt: at(90), last: { outcome: 'claude-limit', at: at(-5) } } }),
    // Same subscription, a request on a published integration: no reset given, seen a moment ago.
    integ({ displayName: 'Dyson', release: { version: '1.0.0' }, featuresFinish: { limitResetAt: null, last: { outcome: 'claude-limit', at: at(-10) } } }),
    integ({ displayName: 'Queued', release: { version: '1.0.0' }, featuresQueued: { at: at(-1) } }),
    // Another person: Claude at work.
    integ({ displayName: 'Bob', launchedBy: { id: 'u2', username: 'bob' }, autopilot: { last: { outcome: 'claude-working', at: at(-2) } } }),
    // Shared token: a limit whose reset is past, and an old note: no longer limited.
    integ({ displayName: 'Past', claudeTokenSource: 'shared', autopilot: { limitResetAt: at(-30), last: { outcome: 'claude-limit', at: at(-40) } } }),
    integ({ displayName: 'Old', claudeTokenSource: 'shared', autopilot: { last: { outcome: 'claude-limit', at: at(-600) } } }),
    // Not counted: simulation, no Claude on the repository.
    integ({ displayName: 'Sim', simulate: true }),
    integ({ displayName: 'NoClaude', claude: false }),
  ], NOW);
  assert.deepEqual(subs.map((s) => s.key), ['user:u1', 'shared', 'user:u2'], 'the limited one first');
  const [alice, shared, bob] = subs;
  assert.deepEqual(alice, {
    key: 'user:u1', shared: false, username: 'alice', repos: 3, working: 0, queued: 1,
    limited: { count: 2, names: ['Oral-B', 'Dyson'], resetAt: at(90) },
  });
  assert.deepEqual([shared.repos, shared.limited, shared.username], [2, null, null]);
  assert.deepEqual([bob.working, bob.limited], [1, null]);
});

test('quota of the menu: the Claude subscriptions, no call to GitHub', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);
    const resetAt = new Date(Date.now() + 3600_000).toISOString();
    await world.app.db.update((state) => {
      const target = state.integrations.find((i) => i.id === body.id);
      Object.assign(target, { claude: true, claudeTokenSource: 'shared' });
      target.autopilot = { limitResetAt: resetAt, last: { outcome: 'claude-limit', at: new Date().toISOString() } };
    });
    const calls = world.github.calls;
    const { claude } = (await world.call('GET', 'quota')).body;
    assert.equal(world.github.calls, calls);
    assert.equal(claude.length, 1);
    assert.deepEqual([claude[0].shared, claude[0].limited.count, claude[0].limited.resetAt, claude[0].limited.names], [true, 1, resetAt, ['Oral-B']]);
    assert.equal(typeof claude[0].mine, 'boolean');
  } finally {
    await world.close();
  }
});
