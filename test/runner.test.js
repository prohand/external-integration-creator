// A step works on a copy of the integration taken at its start; at its end, only what
// it changed is written: what the rest of the app changed meanwhile is kept.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Runner, applyChanges } from '../src/launch/runner.js';

test('applyChanges: only the changed keys, nested objects key by key', () => {
  const target = { a: 1, forum: { queuedAt: 'x', announced: 'by-someone-else' }, featuresFinish: { publishedFor: 7 }, gone: 1 };
  const before = { a: 1, forum: { queuedAt: 'x' }, featuresFinish: { publishedFor: 3 }, gone: 1 };
  const after = { a: 2, forum: { queuedAt: 'y' }, featuresFinish: { publishedFor: 3 } };
  applyChanges(target, before, after);
  assert.deepEqual(target, { a: 2, forum: { queuedAt: 'y', announced: 'by-someone-else' }, featuresFinish: { publishedFor: 7 } });
});

test('a long step does not undo what was written meanwhile', async () => {
  let state = { integrations: [{ id: 'i1', name: 'x', steps: { slow: { status: 'todo' } } }] };
  const db = {
    read: () => state,
    state,
    update: async (fn) => {
      const next = structuredClone(state);
      const out = await fn(next);
      state = next;
      db.state = next;
      return out;
    },
  };
  let release;
  const gate = new Promise((r) => (release = r));
  const steps = [
    {
      id: 'slow',
      title: 'Lente',
      run: async (ctx) => {
        ctx.integ.release = { version: '1.1.0' };
        await ctx.saveInteg();
        await gate;
        ctx.integ.links = { release: 'url' };
      },
    },
  ];
  const runner = new Runner({ db, hub: { publish() {} }, steps, context: async (integ) => ({ integ }) });
  const done = runner.start('i1');
  await new Promise((r) => setTimeout(r, 20));
  // Meanwhile, the rest of the app writes (e.g. « Terminer » remembers the published pull request).
  await db.update((s) => {
    s.integrations[0].featuresFinish = { publishedFor: 7 };
  });
  release();
  await done;
  const integ = state.integrations[0];
  assert.deepEqual(integ.featuresFinish, { publishedFor: 7 }, 'kept');
  assert.deepEqual(integ.release, { version: '1.1.0' });
  assert.deepEqual(integ.links, { release: 'url' });
  assert.equal(integ.steps.slow.status, 'done');
});
