import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startWorld } from './world.js';
import { startFake } from './fakes/server.js';

const component = (id, name, status = 'operational', extra = {}) => ({ id, name, status, group: false, ...extra });

/** A fake status page (Statuspage /api/v2/summary.json). */
async function statusPage(summary) {
  const fake = await startFake(({ path }) => (path === '/api/v2/summary.json' ? (fake.down ? { status: 503, body: {} } : { body: fake.summary }) : undefined));
  fake.summary = summary;
  return fake;
}

test('state of GitHub and Claude: only what the app uses counts', async () => {
  const claude = await statusPage({
    page: { name: 'Claude', url: 'https://status.claude.com' },
    status: { indicator: 'minor', description: 'Partially Degraded Service' },
    components: [
      component('a', 'claude.ai', 'degraded_performance'),
      component('b', 'Claude API (api.anthropic.com)'),
      component('c', 'Claude Code'),
      component('g', 'Claude on Cloud Platforms', 'operational', { group: true }),
    ],
    // Like on 30/11/2026: an incident on claude.ai only.
    incidents: [{ name: 'Claude for Microsoft 365 add-in missing', impact: 'major', status: 'monitoring', shortlink: 'https://stspg.io/x', updated_at: '2026-11-27T19:48:22Z', components: [{ id: 'a', name: 'claude.ai', status: 'degraded_performance' }] }],
    scheduled_maintenances: [],
  });
  const github = await statusPage({
    page: { name: 'GitHub', url: 'https://www.githubstatus.com' },
    components: [component('1', 'API Requests'), component('2', 'Actions', 'partial_outage'), component('3', 'Copilot', 'major_outage'), component('4', 'Packages')],
    incidents: [{ name: 'Delays in Actions runs', impact: 'minor', status: 'investigating', shortlink: 'https://stspg.io/gh', updated_at: '2026-11-30T10:00:00Z', components: [{ id: '2', name: 'Actions' }] }],
    scheduled_maintenances: [],
  });
  const world = await startWorld({ env: { GITHUB_STATUS_URL: github.url, CLAUDE_STATUS_URL: claude.url } });
  try {
    const first = (await world.call('GET', 'services')).body;
    assert.equal(first.claude.level, 'operational', 'claude.ai and its incident are not used by the app');
    assert.deepEqual(first.claude.components.map((c) => c.name), ['Claude API (api.anthropic.com)', 'Claude Code']);
    assert.deepEqual(first.claude.incidents, []);
    assert.equal(first.github.level, 'partial_outage', 'Actions in partial outage; Copilot does not count');
    assert.deepEqual(first.github.components.map((c) => c.name), ['API Requests', 'Actions', 'Packages']);
    assert.deepEqual(first.github.incidents.map((i) => [i.name, i.url, i.components]), [['Delays in Actions runs', 'https://stspg.io/gh', ['Actions']]]);

    // Kept 3 minutes: the pages are not asked at each call.
    const asked = claude.requests.length;
    await world.call('GET', 'services');
    assert.equal(claude.requests.length, asked);

    // An incident on Claude Code, its component not changed yet: « incident ».
    claude.summary.incidents.push({ name: 'Elevated errors on Claude Code', impact: 'minor', status: 'investigating', shortlink: 'https://stspg.io/cc', updated_at: '2026-11-30T11:00:00Z', components: [{ id: 'c', name: 'Claude Code' }] });
  } finally {
    await world.close();
  }
  // A new app (no cache): the incident is seen; a page out of reach is « unknown », never an error.
  github.down = true;
  const again = await startWorld({ env: { GITHUB_STATUS_URL: github.url, CLAUDE_STATUS_URL: claude.url } });
  try {
    const body = (await again.call('GET', 'services')).body;
    assert.equal(body.claude.level, 'incident');
    assert.deepEqual(body.claude.incidents.map((i) => i.name), ['Elevated errors on Claude Code']);
    assert.equal(body.github.level, 'unknown');
    assert.ok(body.github.error);
  } finally {
    await again.close();
    await claude.close?.();
    await github.close?.();
  }
});

test('quota of the menu: what the app knows from GitHub, no call to GitHub', async () => {
  const world = await startWorld();
  try {
    const empty = (await world.call('GET', 'quota')).body;
    assert.equal(empty.tokenSet, true);
    assert.equal(empty.core, null, 'not known before a first call');
    assert.equal(empty.reserve, 500);

    world.github.quotaHeaders = { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '420', 'x-ratelimit-resource': 'core', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 1800) };
    const { body } = await world.call('POST', 'launches', { ...(await import('./world.js')).FORM, simulate: false });
    await world.settle(body.id);
    const calls = world.github.calls;
    const quota = (await world.call('GET', 'quota')).body;
    assert.equal(world.github.calls, calls, 'read from memory');
    assert.deepEqual([quota.core.remaining, quota.core.limit], [420, 5000]);
    assert.ok(quota.core.remaining < quota.reserve, 'short: « À faire » says it');
    assert.equal(quota.top[0].source, 'lancements');
    assert.ok(quota.total.count >= quota.top[0].count);
  } finally {
    await world.close();
  }
});
