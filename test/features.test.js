import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { manifestFeatures } from '../src/live/features.js';
import { ISSUE_CHECKLIST, claudeMdWithFeatures, featuresRequestText, sdkRules } from '../src/launch/texts.js';
import { FORM, startWorld } from './world.js';

const REPO = 'alice/gladys-oral-b';
const TEMPLATE_MANIFEST = readFileSync(new URL('./fixtures/template/gladys-assistant-integration.json', import.meta.url), 'utf8');
const OLD_RULE =
  "- Retirer le code d'exemple du modèle qui ne sert pas à cette intégration (appareils de démonstration, `src/weather.js`, scènes et widgets d'exemple), avec ses entrées du manifeste, ses tests et sa documentation.\n";

function withFeatures(manifestText, { triggers = [], actions = [], widgets = [] }) {
  const manifest = JSON.parse(manifestText);
  manifest.scene_triggers = triggers.map((key) => ({ key, label: { en: key } }));
  manifest.scene_actions = actions.map((key) => ({ key, label: { en: key } }));
  manifest.widgets = widgets.map((key) => ({ key, label: { en: key } }));
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

test('Claude must write scene triggers, scene actions and widgets, not only delete the demo ones', () => {
  const rules = sdkRules('^0.16.1');
  assert.doesNotMatch(rules, /scènes et widgets d'exemple/);
  assert.match(rules, /Déclencheurs, actions de scène et widgets \(obligatoire\)/);
  assert.match(rules, /\*\*remplacer\*\*/);
  assert.doesNotMatch(rules, /\n\n\n/, 'Prettier-clean');
  for (const word of ['scene_triggers', 'scene_actions', 'widgets']) {
    assert.ok(ISSUE_CHECKLIST.some((item) => item.includes(`\`${word}\``)), word);
  }
});

test('the manifest tells which triggers, scene actions and widgets are missing', () => {
  const demo = manifestFeatures(TEMPLATE_MANIFEST);
  assert.deepEqual(demo.missing, ['scene_triggers', 'scene_actions', 'widgets'], 'demo entries do not count');
  assert.equal(demo.demo, true);
  const none = manifestFeatures(withFeatures(TEMPLATE_MANIFEST, {}));
  assert.deepEqual(none.missing, ['scene_triggers', 'scene_actions', 'widgets']);
  assert.equal(none.demo, false);
  const some = manifestFeatures(withFeatures(TEMPLATE_MANIFEST, { triggers: ['brushing_done', 'motion_detected'], widgets: ['brush'] }));
  assert.deepEqual(some.missing, ['scene_actions']);
  assert.deepEqual(some.scene_triggers, { count: 1, keys: ['brushing_done'], demo: 1 });
  assert.equal(manifestFeatures('not json'), null);
  assert.equal(manifestFeatures('[]'), null);
});

test('CLAUDE.md of an older repository gets the new rules, once', () => {
  const old = `# CLAUDE.md\n\n## Objectif\n\nRègles :\n\n${OLD_RULE}\nImage de couverture (obligatoire) :\n`;
  const next = claudeMdWithFeatures(old);
  assert.doesNotMatch(next, /scènes et widgets d'exemple/);
  assert.match(next, /`src\/weather.js`\), avec ses entrées du manifeste, ses tests et sa documentation\.\n\nDéclencheurs, actions de scène et widgets \(obligatoire\) :/);
  assert.match(next, /\n\nImage de couverture/);
  assert.doesNotMatch(next, /\n\n\n/);
  assert.equal(claudeMdWithFeatures(next), null);
  assert.match(claudeMdWithFeatures('# CLAUDE.md\n\nAutre chose.\n'), /Autre chose\.\n\nDéclencheurs, actions de scène et widgets/);
});

test('the message to Claude names only what is missing', () => {
  const text = featuresRequestText(['scene_triggers', 'widgets']);
  assert.match(text, /^@claude Il manque à cette intégration : déclencheurs de scène et widgets\./);
  assert.match(text, /nouvelle branche/);
  assert.ok(text.length < 5000);
  assert.match(featuresRequestText(['scene_triggers', 'scene_actions', 'widgets']), /déclencheurs de scène, actions de scène et widgets/);
});

async function launched(world) {
  await world.call('PUT', 'settings', { claudeToken: 'sk-ant-oat01-x-0123456789abcdefABCDEF' });
  const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
  await world.settle(body.id);
  return body.id;
}

test('« Mes intégrations » lists what each repository lacks and asks Claude to add it', async () => {
  const world = await startWorld();
  try {
    const id = await launched(world);
    const gh = world.github;
    // A repository launched with the old rules: demo entries removed, nothing in their place.
    const manifest = gh.fileAt(REPO, 'gladys-assistant-integration.json');
    gh.commitTo(REPO, 'main', {
      'gladys-assistant-integration.json': withFeatures(manifest, {}),
      'CLAUDE.md': `# CLAUDE.md\n\n## Objectif\n\n${OLD_RULE}`,
    });

    const list = (await world.call('GET', 'features')).body;
    assert.deepEqual(list[id].missing, ['scene_triggers', 'scene_actions', 'widgets']);
    assert.equal(list[id].where, 'main');
    assert.equal(list[id].request, null);

    const asked = await world.call('POST', `launches/${id}/features/request`);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.equal(asked.body.claudeMd, 'CLAUDE.md mis à jour');
    assert.match(gh.fileAt(REPO, 'CLAUDE.md'), /Déclencheurs, actions de scène et widgets \(obligatoire\)/);
    assert.doesNotMatch(gh.fileAt(REPO, 'CLAUDE.md'), /scènes et widgets d'exemple/);
    assert.match(gh.repos.get(REPO).comments.at(-1).body, /^@claude Il manque à cette intégration : déclencheurs de scène, actions de scène et widgets\./);
    assert.ok((await world.call('GET', 'features')).body[id].request.at, 'the request is remembered');

    // Claude's pull request adds them: read from its branch, nothing left to ask.
    const branch = 'claude/issue-1-features';
    gh.commitTo(REPO, branch, {
      'gladys-assistant-integration.json': withFeatures(manifest, { triggers: ['brushing_done'], actions: ['refresh'], widgets: ['brush'] }),
    });
    gh.repos.get(REPO).pulls.push({
      number: 9, state: 'open', head: { ref: branch }, base: { ref: 'main' }, html_url: `https://github.com/${REPO}/pull/9`,
    });
    const after = (await world.call('GET', 'features?force=1')).body[id];
    assert.deepEqual(after.missing, []);
    assert.equal(after.where, 'pr');
    assert.equal(after.pr.number, 9);
    assert.equal((await world.call('POST', `launches/${id}/features/request`)).status, 409, 'nothing missing');
  } finally {
    await world.close();
  }
});

test('simulations are not read on GitHub', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: true });
    await world.settle(body.id);
    assert.deepEqual((await world.call('GET', 'features')).body, {});
    assert.equal((await world.call('POST', `launches/${body.id}/features/request`)).status, 409);
  } finally {
    await world.close();
  }
});
