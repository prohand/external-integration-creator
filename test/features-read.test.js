// « Mes intégrations » with hundreds of repositories: the page gets what is known at once
// (?progress=1), the rest being read in the background; kept on disk across a restart.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { FORM, startWorld } from './world.js';

test('features: the page gets { features, progress }, and the values are kept on disk for a restart', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);

    const first = (await world.call('GET', 'features?progress=1')).body;
    assert.ok(first.features[body.id], JSON.stringify(first));
    assert.equal(first.progress, null, 'read within the few seconds waited');
    assert.equal(first.features[body.id].type, 'device');

    // On disk: the last values, with their date.
    const saved = JSON.parse(readFileSync(join(world.app.config.dataDir, 'features-cache.json'), 'utf8'));
    const entry = saved.entries.find(([id]) => id === body.id);
    assert.ok(entry && typeof entry[2] === 'number');

    // A restart (update): shown at once from the disk, without reading GitHub again.
    const again = createApp({ config: world.app.config, db: world.app.db });
    await again.auth.init();
    await new Promise((resolve) => again.server.listen(0, '127.0.0.1', resolve));
    try {
      const calls = world.github.calls;
      const res = await fetch(`http://127.0.0.1:${again.server.address().port}/api/features?progress=1`);
      const restarted = await res.json();
      assert.equal(restarted.features[body.id].type, 'device');
      assert.equal(world.github.calls, calls, 'fresh values from the disk: no call');
    } finally {
      again.server.closeAllConnections();
      await new Promise((resolve) => again.server.close(resolve));
      again.stopLoops?.();
    }

    // Without ?progress=1 (scripts, tests): the map itself, once everything is read.
    const plain = (await world.call('GET', 'features?force=1')).body;
    assert.ok(plain[body.id] && !('progress' in plain));
  } finally {
    await world.close();
  }
});

test('features: read by packs of 20 repositories (one GraphQL call each), the page filled as it goes', async () => {
  const world = await startWorld();
  const gh = world.github;
  try {
    const manifest = readFileSync(new URL('./fixtures/template/gladys-assistant-integration.json', import.meta.url), 'utf8');
    const names = Array.from({ length: 22 }, (_, i) => `gladys-pack-${String(i).padStart(2, '0')}`);
    for (const name of names) gh.addRepo(`alice/${name}`, { 'gladys-assistant-integration.json': manifest });
    const imported = await world.call('POST', 'import', { repos: names.map((n) => `alice/${n}`) });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));

    const before = gh.fileQueries?.length ?? 0;
    const all = (await world.call('GET', 'features?force=1')).body;
    assert.equal(Object.keys(all).length, 22);
    assert.equal((gh.fileQueries?.length ?? 0) - before, 2, 'two packs: 20 + 2 repositories');
  } finally {
    await world.close();
  }
});

test('after a restart: only the repositories pushed since are read again (branches and features)', async () => {
  const { writeFileSync } = await import('node:fs');
  const world = await startWorld();
  const gh = world.github;
  const restart = async (fn) => {
    const app = createApp({ config: world.app.config, db: world.app.db });
    await app.auth.init();
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    try {
      return await fn(`http://127.0.0.1:${app.server.address().port}/api`);
    } finally {
      app.server.closeAllConnections();
      await new Promise((resolve) => app.server.close(resolve));
    }
  };
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);
    const repo = gh.repos.get('alice/gladys-oral-b');
    repo.refs['old/x'] = repo.refs.main;
    await world.call('GET', 'features?force=1');
    await world.call('GET', 'branches?force=1');

    // Caches older than their 30 / 15 minutes, read 10 minutes ago in full; last push an hour ago.
    const dir = world.app.config.dataDir;
    const age = (file, shape) => {
      const saved = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      saved.entries = saved.entries.map(shape);
      writeFileSync(join(dir, file), JSON.stringify(saved));
    };
    const oldened = () => {
      const now = Date.now();
      age('branches-cache.json', ([id, , value]) => [id, now - 3600_000, value, now - 600_000]);
      age('features-cache.json', ([id, value]) => [id, { ...value, checkedAt: new Date(now - 600_000).toISOString() }, now - 3600_000]);
    };
    repo.pushedAt = new Date(Date.now() - 3600_000).toISOString();
    oldened();
    const counts = () => [gh.branchQueries?.length ?? 0, gh.fileQueries?.length ?? 0, gh.pushedQueries?.length ?? 0];
    let before = counts();
    await restart(async (api) => {
      await (await fetch(`${api}/features`)).json();
      await (await fetch(`${api}/branches`)).json();
    });
    let after = counts();
    assert.deepEqual([after[0] - before[0], after[1] - before[1]], [0, 0], 'nothing pushed: nothing read again');
    assert.equal(after[2] - before[2], 2, 'only the dates of the last push (features, branches)');

    // A push since: read again.
    gh.pushBranch('alice/gladys-oral-b', 'claude/new', ['feat: x'], []);
    oldened();
    before = counts();
    await restart(async (api) => {
      const branches = await (await fetch(`${api}/branches`)).json();
      assert.ok(branches[body.id].branches.some((b) => b.name === 'claude/new'));
    });
    after = counts();
    assert.equal(after[0] - before[0], 1, 'the pushed repository read again');
  } finally {
    await world.close();
  }
});
