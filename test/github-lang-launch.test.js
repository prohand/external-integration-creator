// Texts of the launch written on GitHub in English (Réglages → « Langue des textes
// publiés sur GitHub »), and what the app reads back from them in both languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ISSUE_CHECKLIST,
  ISSUE_CHECKLIST_EN,
  claudeMdText,
  claudeMdWithFeatures,
  featuresRequestText,
  isTrackingIssueTitle,
  issueBody,
  issueTitle,
  reserveBatchMessage,
  sdkRules,
} from '../src/launch/texts.js';
import { autoSpec, autofillFromIdea } from '../src/launch/autofill.js';
import { buildFiles } from '../src/launch/files.js';
import { FORM, startWorld } from './world.js';

const INTEG = {
  displayName: 'Oral-B',
  description: FORM.description,
  spec: 'Lire l’état des brosses à dents en Bluetooth.\n\n- garder `ce texte` tel quel',
  sdk: '^0.16.1',
};
const IDEA = {
  key: 'idea:9',
  name: 'Météo Truc',
  description: 'Weather forecasts and alerts from the Truc weather service.',
  docUrl: 'https://www.home-assistant.io/integrations/truc/',
  access: 'Cloud',
  categories: ['environment'],
};
const FRENCH_WORDS = /\b(Cahier|Développe|intégration|Règles|obligatoire|Garder|Pas de)\b/;

test('tracking issue in English; French unchanged by default', () => {
  assert.equal(issueTitle('Oral-B'), "Développement de l'intégration Oral-B");
  assert.equal(issueTitle('Oral-B', 'en'), 'Oral-B integration development');
  assert.equal(issueBody({ ...INTEG, claude: true }), issueBody({ ...INTEG, claude: true, lang: 'fr' }));

  const body = issueBody({ ...INTEG, claude: true, autoFilled: true, lang: 'en' });
  assert.match(body, /^@claude Develop this Gladys integration with the official SDK `@gladysassistant\/integration-sdk`/);
  assert.match(body, /"Gladys external integrations SDK" section/);
  assert.match(body, /## Integration\n\n\*\*Oral-B\*\*: Oral-B toothbrushes: status, mode and brushing time\.\n/);
  assert.match(body, /## Specification\n\nLire l’état des brosses à dents en Bluetooth\./, 'the specification typed by the person is kept as typed');
  assert.match(body, /## Checklist until publication\n\n- \[ \] fr, de and es descriptions written in the manifest/);
  assert.match(body, /_Issue created by External Integration Studio\._\n$/);
  assert.equal(body.match(/^- \[ \] /gm).length, ISSUE_CHECKLIST.length + 1);
  assert.equal(ISSUE_CHECKLIST_EN.length, ISSUE_CHECKLIST.length);
  for (const [i, item] of ISSUE_CHECKLIST.entries()) {
    // Same code words (`scene_triggers`, `npm test`…) item for item.
    assert.deepEqual(ISSUE_CHECKLIST_EN[i].match(/`[^`]+`/g), item.match(/`[^`]+`/g), item);
  }
  assert.doesNotMatch(body.replace(/## Specification[\s\S]*?## Checklist/, ''), FRENCH_WORDS);
  assert.match(issueBody({ ...INTEG, spec: '', claude: false, lang: 'en' }), /^## Integration[\s\S]*_No detailed specification\._/);
});

test('the tracking issue is found again whatever the language it was written in', () => {
  assert.equal(isTrackingIssueTitle("Développement de l'intégration Oral-B", 'Oral-B'), true);
  assert.equal(isTrackingIssueTitle('Oral-B integration development', 'Oral-B'), true);
  assert.equal(isTrackingIssueTitle('Oral-B integration development', 'Oral'), false);
  assert.equal(isTrackingIssueTitle('Bug: Oral-B integration development', 'Oral-B'), false);
});

test('CLAUDE.md « Objective » in English, the specification kept as typed', () => {
  const fr = claudeMdText('# CLAUDE.md\n\nTemplate.\n', INTEG);
  assert.equal(fr, claudeMdText('# CLAUDE.md\n\nTemplate.\n', { ...INTEG, lang: 'fr' }));
  const en = claudeMdText('# CLAUDE.md\n\nTemplate.\n', { ...INTEG, lang: 'en' });
  assert.match(en, /^# CLAUDE\.md\n\nTemplate\.\n\n## Objective\n\nThis integration is called \*\*Oral-B\*\*\. Oral-B toothbrushes/);
  assert.ok(en.includes('```text\nLire l’état des brosses à dents en Bluetooth.\n\n- garder `ce texte` tel quel\n```'));
  assert.ok(en.includes(sdkRules('^0.16.1', 'en')));
  assert.match(en, /Gladys external integrations SDK \(required\):/);
  assert.match(en, /Scene triggers, scene actions and widgets \(required\):/);
  assert.match(en, /Manifest: transports, countries and languages \(required\):/);
  assert.match(en, /Cover image \(required, do not keep the template's\):/);
  assert.match(en, /- Do not open a pull request: External Integration Studio opens it/);
  assert.doesNotMatch(en.replace(/```text[\s\S]*?```/, ''), FRENCH_WORDS);
  assert.match(claudeMdText(null, { ...INTEG, spec: '', lang: 'en' }), /_No detailed specification: start from the description\._/);

  // The section is replaced, not added twice, when the language changes (both ways).
  const back = claudeMdText(en, { ...INTEG, lang: 'fr' });
  assert.equal((back.match(/^## Objecti/gm) ?? []).length, 1);
  assert.match(back, /^## Objectif$/m);
  const again = claudeMdText(fr, { ...INTEG, lang: 'en' });
  assert.equal((again.match(/^## Objecti/gm) ?? []).length, 1);
  assert.equal(again, en);
});

test('CLAUDE.md rules for « Demander à Claude »: recognised in French and in English', () => {
  const fr = claudeMdText('# CLAUDE.md\n', INTEG);
  const en = claudeMdText('# CLAUDE.md\n', { ...INTEG, lang: 'en' });
  for (const lang of ['fr', 'en']) {
    assert.equal(claudeMdWithFeatures(fr, lang), null, `French CLAUDE.md, ${lang}`);
    assert.equal(claudeMdWithFeatures(en, lang), null, `English CLAUDE.md, ${lang}`);
  }
  // No rules yet: added in the language asked, once.
  const added = claudeMdWithFeatures('# CLAUDE.md\n\nSomething else.\n', 'en');
  assert.match(added, /Something else\.\n\nScene triggers, scene actions and widgets \(required\):\n\n- Except for an integration of type `calendar`/);
  assert.match(added, /\n\nManifest: transports, countries and languages \(required\):\n/);
  assert.equal(claudeMdWithFeatures(added, 'en'), null);
  assert.equal(claudeMdWithFeatures(added, 'fr'), null);
  // English rules written before the calendar / AI exception and the optional types: completed.
  const older = en
    .replace(/- Except for an integration of type `calendar`.*\n/, '')
    .replace(/- For types other than `device`.*\n/, '');
  const completed = claudeMdWithFeatures(older, 'en');
  assert.equal(completed, en);
  // Default: French, as before.
  assert.match(claudeMdWithFeatures('# CLAUDE.md\n\nAutre chose.\n'), /Autre chose\.\n\nDéclencheurs, actions de scène et widgets/);
});

test('request to Claude for what is missing, in English', () => {
  assert.equal(featuresRequestText(['widgets']), featuresRequestText(['widgets'], 'fr'));
  const text = featuresRequestText(['scene_triggers', 'scene_actions', 'translations'], 'en');
  assert.match(text, /^@claude This integration is missing: scene triggers, scene actions and German \(de\) and Spanish \(es\) translations\. /);
  assert.match(text, /Rules to follow \(also in `CLAUDE\.md`; they replace the old rule/);
  assert.match(text, /^- `widgets`: at least one dashboard widget/m);
  assert.match(text, /Also check the manifest:\n\n- `transports`:/);
  assert.match(text, /Do not open a pull request: External Integration Studio opens it\.\n$/);
  assert.doesNotMatch(text, /Scene triggers, scene actions and widgets \(required\)/, 'only the rules, not their title');
  assert.doesNotMatch(text, FRENCH_WORDS);
  assert.equal(featuresRequestText(['widgets'], 'en').split('\n')[0].startsWith('@claude This integration is missing: widgets.'), true);
});

test('automatic specification in English; the Home Assistant page is read back in both languages', () => {
  assert.equal(autoSpec(IDEA), autoSpec(IDEA, 'fr'));
  assert.equal(autofillFromIdea(IDEA).spec, autoSpec(IDEA));
  const en = autofillFromIdea(IDEA, 'en').spec;
  assert.equal(
    en,
    [
      'Bring the Home Assistant integration "Météo Truc" to Gladys.',
      'What it does: Weather forecasts and alerts from the Truc weather service.',
      'Home Assistant documentation: https://www.home-assistant.io/integrations/truc/',
      'Access: Cloud.',
      '',
      'Start with the main features, locally when possible, with tests.',
      'Also write real fr, de and es descriptions in the manifest (10 to 100 characters): the ones from the launch are generic.',
    ].join('\n'),
  );
  // The forum « Je prends » (always French) links the Home Assistant page, whatever the spec language.
  for (const spec of [autoSpec(IDEA), en]) {
    const message = reserveBatchMessage([{ displayName: 'Météo Truc', spec, owner: 'alice', repoName: 'gladys-meteo-truc' }]);
    assert.match(message, /^Je prends :\n\n- \*\*Météo Truc\*\* \(\[équivalent Home Assistant\]\(https:\/\/www\.home-assistant\.io\/integrations\/truc\/\)\)/);
  }
});

test('the personalization commit writes CLAUDE.md in the GitHub language', () => {
  const dir = new URL('./fixtures/template/', import.meta.url);
  const read = (p) => {
    try {
      return readFileSync(new URL(p, dir), 'utf8');
    } catch {
      return null;
    }
  };
  const sources = Object.fromEntries(
    ['gladys-assistant-integration.json', 'package.json', 'package-lock.json', 'CHANGELOG.md', 'CLAUDE.md', '.github/workflows/ci.yml'].map((p) => [p, read(p)]),
  );
  const integ = { ...FORM, owner: 'alice', keywords: [], claude: true, maxTurns: 50 };
  const fr = buildFiles(integ, sources, 'main').files;
  const en = buildFiles(integ, sources, 'main', { lang: 'en' }).files;
  assert.deepEqual(buildFiles(integ, sources, 'main', { lang: 'fr' }).files, fr);
  assert.match(fr['CLAUDE.md'], /## Objectif\n/);
  assert.match(en['CLAUDE.md'], /## Objective\n/);
  assert.doesNotMatch(en['CLAUDE.md'], /## Objectif\n/);
  // README: the French description line only in French.
  assert.equal(en['README.md'], fr['README.md'].replace(/_[^\n]*_\n\n(?=An external)/, ''));
  // The other files do not depend on the setting (SECURITY.md, CHANGELOG.md in English, docs one per language).
  for (const path of Object.keys(fr).filter((p) => !['CLAUDE.md', 'README.md'].includes(p))) assert.equal(en[path], fr[path], path);
});

test('a real launch with the GitHub language in English: issue, CLAUDE.md, labels', async () => {
  const world = await startWorld();
  try {
    await world.call('PUT', 'settings', { claudeToken: 'sk-ant-oat01-real-secret-0123456789abcdefABCD', githubLang: 'en' });
    const { status, body } = await world.call('POST', 'launches/quick', { ideaKey: 'idea:28', simulate: false });
    assert.equal(status, 200, JSON.stringify(body));
    const done = await world.settle(body.id);
    assert.equal(done.status, 'done', JSON.stringify(done.stepList.map((s) => [s.id, s.status, s.message])));
    const repo = world.github.repos.get('alice/gladys-oral-b');
    const [issue] = repo.issues;
    assert.equal(issue.title, 'Oral-B integration development');
    assert.match(issue.body, /^@claude Develop this Gladys integration/);
    assert.match(issue.body, /- \[ \] fr, de and es descriptions written in the manifest/);
    assert.match(issue.body, /## Specification\n\nBring the Home Assistant integration "Oral-B" to Gladys\./);
    assert.deepEqual(issue.labels, ['en cours', 'claude'], 'label names unchanged');
    const files = world.github.filesOf(repo);
    assert.match(files['CLAUDE.md'], /## Objective\n[\s\S]*Bring the Home Assistant integration "Oral-B" to Gladys\./);
    assert.deepEqual([...repo.labels.keys()], ['claude', 'en cours', 'publication']);
    assert.deepEqual(
      [...repo.labels.values()].map((l) => l.description),
      ['Work assigned to Claude', 'Development in progress', 'Ready for the Gladys store'],
    );
  } finally {
    await world.close();
  }
});

test('« Appliquer aux dépôts déjà lancés »: the claude.yml commit in the GitHub language', async () => {
  const world = await startWorld();
  try {
    await world.call('PUT', 'settings', { claudeToken: 'sk-ant-oat01-real-secret-0123456789abcdefABCD', claudeMaxTurns: 40 });
    await world.settle((await world.call('POST', 'launches', { ...FORM, simulate: false })).body.id);
    const commitMessages = () =>
      world.github.requests.filter((r) => r.method === 'PUT' && r.path.endsWith('/contents/.github/workflows/claude.yml')).map((r) => r.body.message);

    await world.call('PUT', 'settings', { claudeMaxTurns: 120, claudeModel: 'sonnet' });
    assert.equal((await world.call('POST', 'settings/claude/apply')).status, 200);
    await world.call('PUT', 'settings', { claudeMaxTurns: 90, claudeEffort: 'low', githubLang: 'en' });
    assert.equal((await world.call('POST', 'settings/claude/apply')).status, 200);
    assert.deepEqual(commitMessages(), ['chore(claude): 120 tours, modèle sonnet', 'chore(claude): 90 turns, model sonnet, effort low']);
  } finally {
    await world.close();
  }
});

test('README: the French description only when the GitHub texts are in French', async () => {
  const { readmeText } = await import('../src/launch/texts.js');
  const info = { displayName: 'Oral-B', description: { en: 'Toothbrushes', fr: 'Brosses à dents' }, repoUrl: 'https://github.com/me/gladys-oral-b', image: 'ghcr.io/me/gladys-oral-b', owner: 'me', repo: 'gladys-oral-b', sdk: null };
  const fr = readmeText(info);
  const en = readmeText({ ...info, lang: 'en' });
  assert.ok(fr.includes('Toothbrushes\n\n_Brosses à dents_\n\nAn external integration'));
  assert.ok(en.includes('Toothbrushes\n\nAn external integration'));
  assert.ok(!en.includes('Brosses à dents'));
});

test('claude.yml commit: one turn is singular in both languages', async () => {
  const { inLangN } = await import('../src/i18n.js');
  assert.equal(inLangN('en', 1, 'chore(claude): {n} tour', 'chore(claude): {n} tours'), 'chore(claude): 1 turn');
  assert.equal(inLangN('en', 90, 'chore(claude): {n} tour', 'chore(claude): {n} tours'), 'chore(claude): 90 turns');
  assert.equal(inLangN('fr', 1, 'chore(claude): {n} tour', 'chore(claude): {n} tours'), 'chore(claude): 1 tour');
});
