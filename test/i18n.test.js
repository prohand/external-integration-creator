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

test('server texts: filled French texts are matched back to their English version', async () => {
  const { makeTranslator } = await import('../public/i18n-core.js');
  const { filled } = makeTranslator({
    'Dépôt {repo} créé': 'Repository {repo} created',
    '{step} : {message}': '{step}: {message}',
    'Création du dépôt': 'Creating the repository',
    'Nom déjà pris': 'Name already taken',
    'Le tracker indique « {status} »': 'The tracker says “{status}”',
    Libre: 'Available',
    '{what} effacé': '{what} cleared',
  });
  assert.equal(filled('Dépôt gladys-x créé'), 'Repository gladys-x created');
  assert.equal(filled('Création du dépôt : Nom déjà pris'), 'Creating the repository: Name already taken'); // parts translated too
  assert.equal(filled('Le tracker indique « Libre »'), 'The tracker says “Available”');
  assert.equal(filled('✓ Dépôt gladys-a créé\n✗ Nom déjà pris'), '✓ Repository gladys-a created\n✗ Name already taken'); // line by line, marks kept
  assert.equal(filled('Texte inconnu'), 'Texte inconnu');
  assert.equal(filled('Libre effacé'), 'Available cleared');
  assert.equal(filled('Le tracker indique « Tout est effacé »'), 'The tracker says “Tout est effacé”'); // a loose shape, not inside a message
  // a part of a message is not cut again on « : » (content from GitHub)
  assert.equal(filled('Le tracker indique « a : b »'), 'The tracker says “a : b”');
  assert.equal(filled('  Libre '), '  Available ');
  assert.equal(filled(42), 42);
  // shapes: only the server's texts are searched by their shape
  const browser = makeTranslator({ '{day} à {time}': '{day} at {time}', Libre: 'Available' }, {});
  assert.equal(browser.filled('Aucune réservation à ce nom'), 'Aucune réservation à ce nom');
  assert.equal(browser.filled('Libre'), 'Available');
});

test('server: msg() and msgn() fill the French text, translate() gives the English one', async () => {
  const { msg, msgn, translate } = await import('../src/i18n.js');
  assert.equal(msg('Erreur {status}', { status: 500 }), 'Erreur 500');
  assert.equal(msgn(0, 'dans {n} jour', 'dans {n} jours'), 'dans 0 jour');
  assert.equal(msgn(3, 'dans {n} jour', 'dans {n} jours'), 'dans 3 jours');
  const text = msg('Impossible de joindre {host} ({reason})', { host: 'api.github.com', reason: 'délai dépassé' });
  assert.equal(text, 'Impossible de joindre api.github.com (délai dépassé)');
  assert.equal(translate('en', text), 'Can’t reach api.github.com (timed out)');
  assert.equal(translate('fr', text), text);
});
