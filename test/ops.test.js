import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Backups } from '../src/ops/backup.js';
import { alertRequest } from '../src/ops/alerts.js';
import { Health, prometheusText } from '../src/ops/health.js';
import { publicSettings, validateSettingsUpdate } from '../src/settings.js';
import { msg } from '../src/i18n.js';
import { setLogLang } from '../src/log.js';
import { startApp } from './helpers.js';
import { HEADERS } from './world.js';

/** A service receiving the alerts: { url, received: [{ path, headers, body }], status }. */
async function startAlertSink() {
  const sink = { received: [], status: 200 };
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    sink.received.push({ path: req.url, headers: req.headers, body: JSON.parse(text || '{}') });
    res.writeHead(sink.status);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  sink.url = `http://127.0.0.1:${server.address().port}`;
  sink.close = () => server.close();
  return sink;
}

test('backup: one compressed copy of state.json a day, the oldest ones removed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ic-backup-'));
  try {
    let day = new Date(2026, 10, 1, 12);
    const backups = new Backups({ dataDir: dir, keep: 3, now: () => day });
    assert.equal(await backups.run(), null, 'nothing to save yet');
    await writeFile(join(dir, 'state.json'), '{"n":1}');
    assert.equal(await backups.run(), 'state-2026-11-01.json.gz');
    assert.equal(await backups.run(), null, 'once a day');
    assert.equal(gunzipSync(await readFile(join(dir, 'backups', 'state-2026-11-01.json.gz'))).toString(), '{"n":1}');
    for (let d = 2; d <= 5; d += 1) {
      day = new Date(2026, 10, d, 12);
      await backups.run();
    }
    assert.deepEqual(await readdir(join(dir, 'backups')), ['state-2026-11-03.json.gz', 'state-2026-11-04.json.gz', 'state-2026-11-05.json.gz']);
    assert.ok(backups.lastAt > 0);
    // Off: nothing written.
    assert.equal(await new Backups({ dataDir: dir, keep: 0, now: () => new Date(2026, 10, 9) }).run(), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('alerts: ntfy gets its JSON message on the server address, a webhook gets title, message and text', () => {
  const alert = { title: 'Zigbee (alice/gladys-zigbee)', message: 'Claude s’est arrêté.', link: 'https://github.com/alice/gladys-zigbee' };
  const ntfy = alertRequest('ntfy', 'https://ntfy.example.com/sub/mon-sujet', alert);
  assert.equal(ntfy.url, 'https://ntfy.example.com/sub');
  assert.deepEqual(ntfy.body, { topic: 'mon-sujet', title: alert.title, message: alert.message, click: alert.link, tags: ['warning'] });
  assert.throws(() => alertRequest('ntfy', 'https://ntfy.sh/', alert), /sans sujet/);
  const hook = alertRequest('json', 'https://hooks.example.com/x?key=1', alert);
  assert.equal(hook.url, 'https://hooks.example.com/x?key=1');
  assert.equal(hook.body.text, `${alert.title}\n${alert.message}\n${alert.link}`);
  assert.equal(hook.body.content, hook.body.text);
});

test('settings: the address of the alerts is a secret (only its host is shown), and must be an http(s) address', () => {
  assert.throws(() => validateSettingsUpdate({ alertUrl: 'ftp://exemple.fr/sujet' }), /Adresse des alertes invalide/);
  assert.throws(() => validateSettingsUpdate({ alertUrl: 'https://user:pass@ntfy.sh/sujet' }), /Adresse des alertes invalide/);
  assert.throws(() => validateSettingsUpdate({ alertFormat: 'sms' }), /Format des alertes inconnu/);
  assert.equal(validateSettingsUpdate({ alertUrl: 'https://ntfy.sh/mon-sujet-secret' }).secrets.alertUrl, 'https://ntfy.sh/mon-sujet-secret');
  const shown = publicSettings({ settings: {}, secrets: { alertUrl: 'https://ntfy.sh/mon-sujet-secret', alertToken: 'tk_12345678' } });
  assert.equal(shown.alertUrlSet, true);
  assert.equal(shown.alertTokenSet, true);
  assert.equal(shown.alertUrlHint, 'ntfy.sh');
  assert.equal(shown.alertFormat, 'ntfy');
  assert.ok(!JSON.stringify(shown).includes('mon-sujet-secret'));
});

test('alerts: test button, same alert once a day, sent again once the cause is over; a refusing service is said', async () => {
  const sink = await startAlertSink();
  const app = await startApp();
  const call = (method, path, body) =>
    fetch(`${app.base}/api/${path}`, { method, headers: HEADERS, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    assert.equal((await call('POST', 'alerts/test')).status, 400, 'no address yet');
    assert.equal(await app.alerts.notify('k', { title: 't', message: 'm' }), false, 'off: nothing sent');
    await call('PUT', 'settings', { alertUrl: `${sink.url}/hook`, alertFormat: 'json', alertToken: 'tk_12345678' });
    assert.equal((await call('GET', 'status')).body.alertsSet, true);

    assert.deepEqual((await call('POST', 'alerts/test')).body, { ok: true });
    assert.equal(sink.received[0].path, '/hook');
    assert.equal(sink.received[0].headers.authorization, 'Bearer tk_12345678');
    assert.match(sink.received[0].body.message, /Alerte d’essai/);

    const alert = { title: 'Zigbee', message: 'Claude s’est arrêté.' };
    assert.equal(await app.alerts.notify('claude-stopped:1', alert), true);
    assert.equal(await app.alerts.notify('claude-stopped:1', alert), false, 'not twice a day');
    await app.alerts.clear('claude-stopped:1');
    assert.equal(await app.alerts.notify('claude-stopped:1', alert), true, 'over, then again: said again');
    assert.equal(sink.received.length, 3);

    // An integration needing a person: one alert, with the link of its repository.
    const integ = { id: 'i1', displayName: 'Zigbee', owner: 'alice', repoName: 'gladys-zigbee' };
    await app.autopilot.onOutcome(integ, 'claude-stopped');
    await app.autopilot.onOutcome(integ, 'claude-stopped');
    await app.autopilot.onOutcome(integ, 'ci-failed'); // Claude was asked to fix it: not given up yet
    assert.equal(sink.received.length, 4);
    assert.equal(sink.received[3].body.title, 'Zigbee (alice/gladys-zigbee)');
    assert.match(sink.received[3].body.link, /\/alice\/gladys-zigbee$/);

    sink.status = 500;
    const failed = await call('POST', 'alerts/test');
    assert.equal(failed.status, 502);
    assert.match(failed.body.error, /a répondu 500/);
    assert.equal(await app.alerts.notify('other', alert), false, 'a failed alert never throws');
    assert.equal(app.alerts.failed, 1);
  } finally {
    await app.close();
    sink.close();
  }
});

test('alerts: sent in English when Réglages → Alertes says so, unchanged in French', async () => {
  const sink = await startAlertSink();
  const app = await startApp();
  const put = (body) => fetch(`${app.base}/api/settings`, { method: 'PUT', headers: HEADERS, body: JSON.stringify(body) });
  const backup = { title: msg('Sauvegarde en échec'), message: msg('La sauvegarde automatique de state.json a échoué : {error}', { error: 'ENOSPC' }) };
  try {
    await put({ alertUrl: `${sink.url}/hook`, alertFormat: 'json', serverLang: 'en' });
    assert.equal((await fetch(`${app.base}/api/alerts/test`, { method: 'POST', headers: HEADERS })).status, 200);
    assert.equal(sink.received[0].body.message, 'Test alert: alerts do arrive here.');
    assert.equal(await app.alerts.notify('backup', backup), true);
    assert.equal(sink.received[1].body.title, 'Backup failed');
    assert.equal(sink.received[1].body.message, 'The automatic backup of state.json failed: ENOSPC');
    assert.equal(sink.received[1].body.text, `${sink.received[1].body.title}\n${sink.received[1].body.message}`);
    assert.equal(backup.title, 'Sauvegarde en échec', 'the alert itself is left as it is');

    await put({ serverLang: 'fr' });
    await app.alerts.clear('backup');
    assert.equal(await app.alerts.notify('backup', backup), true);
    assert.deepEqual([sink.received[2].body.title, sink.received[2].body.message], [backup.title, backup.message]);
  } finally {
    setLogLang('fr'); // the settings saved above set the language of the logs too
    await app.close();
    sink.close();
  }
});

test('/healthz says when the state cannot be saved; /metrics needs METRICS_TOKEN', async () => {
  const app = await startApp({ METRICS_TOKEN: 'metrics-token-0123456789' });
  try {
    assert.deepEqual(await (await fetch(`${app.base}/healthz`)).json(), { ok: true });
    assert.equal((await fetch(`${app.base}/metrics`)).status, 404, 'no token given');
    assert.equal((await fetch(`${app.base}/metrics`, { headers: { authorization: 'Bearer wrong-token-0123456789xx' } })).status, 404);
    await app.autopilot.checkAll();
    const res = await fetch(`${app.base}/metrics`, { headers: { authorization: 'Bearer metrics-token-0123456789' } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/plain/);
    const text = await res.text();
    assert.match(text, /^eis_info\{version="\d+\.\d+\.\d+"\} 1$/m);
    assert.match(text, /^eis_state_write_ok 1$/m);
    assert.match(text, /^eis_loop_runs_total\{loop="fin automatique"\} 1$/m);
    assert.match(text, /^eis_integrations\{kind="real"\} 0$/m);

    app.db.lastError = 'ENOSPC: no space left on device';
    const sick = await fetch(`${app.base}/healthz`);
    assert.equal(sick.status, 503);
    assert.equal((await sick.json()).ok, false);
    app.db.lastError = null;
  } finally {
    await app.close();
  }
  // Without METRICS_TOKEN: no /metrics at all.
  const closed = await startApp();
  try {
    assert.equal((await fetch(`${closed.base}/metrics`, { headers: { authorization: 'Bearer ' } })).status, 404);
  } finally {
    await closed.close();
  }
});

test('health: the passes of a loop are counted, with its failures; the Prometheus text escapes labels', async () => {
  const health = new Health();
  const loop = { n: 0, async pass() { this.n += 1; if (this.n === 2) throw new Error('boom'); return this.n; } };
  health.wrap('boucle', loop, 'pass');
  assert.equal(await loop.pass(), 1);
  await assert.rejects(loop.pass(), /boom/);
  assert.deepEqual({ runs: health.loop('boucle').runs, errors: health.loop('boucle').errors, lastError: health.loop('boucle').lastError }, { runs: 2, errors: 1, lastError: 'boom' });
  assert.equal(
    prometheusText([{ name: 'x_total', help: 'Help.', type: 'counter', values: [{ labels: { source: 'file « "a" »' }, value: 2 }, { value: NaN }] }]),
    '# HELP x_total Help.\n# TYPE x_total counter\nx_total{source="file « \\"a\\" »"} 2\n',
  );
});
