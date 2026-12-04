import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, extractCalls, htmlKeys, looksFrench, tokenize } from '../scripts/i18n-check.js';

test('every interface text has its English version (npm run i18n)', async () => {
  const { problems, count } = await check();
  assert.deepEqual(problems, []);
  assert.ok(count > 100, `only ${count} texts given to t()`);
});

test('the checker reads the texts given to t(), tn() and tParts()', () => {
  const src = `
    // t('in a comment') is ignored
    const a = t('Bonjour {name}', { name });
    const b = tn(list.length, '{n} idée', '{n} idées');
    const c = tParts(\`Ouvrez {link}\`, { link });
    const d = x / 2 / t("Deux");
    const e = /t\\('not a call'\\)/.test(s);
    const f = obj.t('a method');
    const g = t(\`Lancer \${name}\`);
    const h = \`\${a / 2} min\` + t('Après') + b / 3; // a division inside \${…}
  `;
  const { keys, bad } = extractCalls(tokenize(src));
  assert.deepEqual(keys.map((k) => k.key), ['Bonjour {name}', '{n} idée', '{n} idées', 'Ouvrez {link}', 'Deux', 'Après']);
  assert.equal(bad.length, 1); // the template with ${…}
});

test('the checker reads the texts of index.html marked data-i18n', () => {
  const html = '<a href="#/" title="Réglages" data-i18n><svg></svg><span class="x" data-i18n>Mode&nbsp;: rien</span></a><p>Hors</p>';
  assert.deepEqual(htmlKeys(html).map((k) => k.key), ['Réglages', 'Mode\u00a0: rien']);
});

test('looksFrench spots labels, not CSS classes or brands', () => {
  assert.ok(looksFrench('Annuler'));
  assert.ok(looksFrench('Créer le dépôt'));
  assert.ok(looksFrench('pas de jeton pour le moment'));
  assert.ok(!looksFrench('button button-primary'));
  assert.ok(!looksFrench('GitHub'));
  assert.ok(!looksFrench('api/status'));
});

test('t(), tn() and tParts() in English', async () => {
  // The language chosen in « this browser »: English, whatever the language of the machine.
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => 'en', setItem() {} }, configurable: true, writable: true });
  const { lang, t, tn, tParts } = await import('../public/i18n.js');
  assert.equal(lang, 'en');
  assert.equal(t('Annuler'), 'Cancel');
  assert.equal(t('Erreur {status}', { status: 404 }), 'Error 404');
  assert.equal(t('Texte sans traduction {x}', { x: 1 }), 'Texte sans traduction 1'); // French kept
  assert.equal(t('Mode simulation\u00a0: rien n’est créé'), 'Simulation mode: nothing is created'); // non-breaking space
  assert.equal(tn(1, 'dans {n} jour', 'dans {n} jours'), 'in 1 day');
  assert.equal(tn(0, 'dans {n} jour', 'dans {n} jours'), 'in 0 days'); // English: 0 is plural
  const link = { node: true };
  assert.deepEqual(tParts('Votre jeton {kind} a expiré le {when}.', { kind: link, when: 'x' }), ['Your ', link, ' token expired on ', 'x', '.']);
});
