import { test } from 'node:test';
import assert from 'node:assert/strict';
import { msg } from '../src/i18n.js';
import { log, registerSecret, setLogLang, setLogLevel } from '../src/log.js';

/** The lines written on stdout while `fn` runs. */
function captured(fn) {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = write;
  }
  return lines.map((l) => l.replace(/^\S+ \S+\s+/, '').trimEnd()); // without the time and the level
}

test('log lines: in English when Réglages → Alertes says so, unknown lines unchanged, French by default', () => {
  setLogLevel('info');
  registerSecret('very-secret-1234');
  const line = msg('Sauvegarde écrite : {name}', { name: 'state-2026-12-04.json.gz' });
  try {
    assert.deepEqual(captured(() => log.info(line)), ['Sauvegarde écrite : state-2026-12-04.json.gz']);
    setLogLang('en');
    assert.deepEqual(
      captured(() => {
        log.info(line);
        log.info(msg('Tracker illisible au démarrage : {error}', { error: msg("Limite d'appels GitHub atteinte.") })); // the nested text too
        log.info('Ligne inconnue du dictionnaire');
        log.info(msg('Compte : {action}', { action: 'very-secret-1234' }), { n: 1 }); // still masked, data kept
      }),
      [
        'Backup written: state-2026-12-04.json.gz',
        'Tracker unreadable at startup: GitHub rate limit reached.',
        'Ligne inconnue du dictionnaire',
        'Account: *** {"n":1}',
      ],
    );
  } finally {
    setLogLang('fr');
  }
  assert.deepEqual(captured(() => log.info(line)), ['Sauvegarde écrite : state-2026-12-04.json.gz']);
});
