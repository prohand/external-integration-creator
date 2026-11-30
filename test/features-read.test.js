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
