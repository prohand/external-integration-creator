// -----------------------------------------------------------------------------
// Exploitation: health, metrics, alerts sent outside the app, backups.
// One part of the application: see ../app.js, which installs the parts in order
// on the shared `app` object.
// -----------------------------------------------------------------------------

import { QUOTA_RESOURCES, RESERVE_CALLS, callsLastHour } from '../github.js';
import { Alerts } from '../ops/alerts.js';
import { Backups } from '../ops/backup.js';
import { Health, prometheusText } from '../ops/health.js';
import { tokenFingerprint } from '../github-cache.js';
import { log } from '../log.js';
import { MAX_FIX_REQUESTS } from '../live/autopilot.js';
import { DEFAULT_SETTINGS } from '../settings.js';
import { APP_VERSION } from './shared.js';

/** @param {object} app - what the parts share (see ../app.js) */
export function installOps(app) {
  const { config, db, ghClients } = app;

  // --- exploitation: health, alerts sent outside the app, backups ---------------------
  const health = new Health();
  const alerts = new Alerts({
    db,
    timeoutMs: config.httpTimeoutMs,
    target: () => ({
      url: db.state.secrets?.alertUrl || '',
      format: db.state.settings?.alertFormat ?? DEFAULT_SETTINGS.alertFormat,
      token: db.state.secrets?.alertToken || '',
    }),
  });
  const backups = new Backups({ dataDir: config.dataDir, keep: config.backupKeep });
  /** Today's backup of state.json, when not done yet (called at start, then every hour). */
  const runBackup = () =>
    health
      .track('sauvegarde', () => backups.run())
      .then((name) => {
        if (name) log.info(`Sauvegarde écrite : ${name}`);
        return alerts.clear('backup');
      })
      .catch((err) => {
        log.warn(`Sauvegarde de state.json en échec : ${err.message}`);
        return alerts.notify('backup', { title: 'Sauvegarde en échec', message: `La sauvegarde automatique de state.json a échoué : ${err.message}` });
      });

  // What needs a person on one integration: said once a day at most, until it is over.
  const INTEG_ALERTS = {
    'claude-stopped': 'Claude s’est arrêté sur une erreur. Ouvrez la page de suivi (« Relancer Claude »).',
    'claude-limit': 'Limite d’abonnement Claude atteinte : Claude reprendra quand elle sera passée.',
    'ci-failed': `La CI échoue encore après ${MAX_FIX_REQUESTS} demandes de correction à Claude : à regarder à la main.`,
    'publish-error': 'La publication de la nouvelle version a échoué. Ouvrez la page de suivi.',
  };
  async function alertOutcome(integ, outcome) {
    for (const kind of Object.keys(INTEG_ALERTS)) if (kind !== outcome) await alerts.clear(`${kind}:${integ.id}`);
    if (!INTEG_ALERTS[outcome]) return;
    await alerts.notify(`${outcome}:${integ.id}`, {
      title: `${integ.displayName} (${integ.owner}/${integ.repoName})`,
      message: INTEG_ALERTS[outcome],
      link: `${config.githubWebUrl}/${integ.owner}/${integ.repoName}`,
    });
  }
  /** GitHub quota of a token under the reserve: the background loops wait, said once per reset. */
  async function alertQuotas() {
    if (!alerts.enabled) return;
    for (const client of ghClients.values()) {
      const q = client.token ? client.quota() : null;
      if (!q || q.remaining >= RESERVE_CALLS) continue;
      await alerts.notify(`quota:${tokenFingerprint(client.token)}:${q.resetAt ?? ''}`, {
        title: 'Quota GitHub presque épuisé',
        message:
          `Il reste ${q.remaining} appels${q.limit ? ` sur ${q.limit}` : ''} pour un jeton GitHub : les boucles automatiques attendent` +
          `${q.resetAt ? ` la remise à zéro de ${new Date(q.resetAt).toLocaleTimeString('fr-FR')}` : ' la remise à zéro'}.`,
      });
    }
  }
  /** Numbers for /metrics (Prometheus). */
  function metrics() {
    const integrations = db.state.integrations ?? [];
    const real = integrations.filter((i) => !i.simulate);
    const quota = (field) =>
      [...ghClients.values()]
        .filter((c) => c.token)
        .flatMap((c) => QUOTA_RESOURCES.map((resource) => ({ labels: { resource, token: tokenFingerprint(c.token) }, value: c.quota(resource)?.[field] })));
    const loops = (pick) => [...health.loops].map(([loop, l]) => ({ labels: { loop }, value: pick(l) }));
    const memory = process.memoryUsage();
    return prometheusText([
      { name: 'eis_info', help: 'Version of the app.', values: [{ labels: { version: APP_VERSION }, value: 1 }] },
      { name: 'eis_uptime_seconds', help: 'Seconds since the app started.', values: [{ value: Math.round((Date.now() - health.startedAt) / 1000) }] },
      { name: 'eis_memory_rss_bytes', help: 'Memory used by the process.', values: [{ value: memory.rss }] },
      { name: 'eis_heap_used_bytes', help: 'JavaScript heap used.', values: [{ value: memory.heapUsed }] },
      { name: 'eis_state_write_ok', help: '1 when the last write of state.json went through.', values: [{ value: db.lastError ? 0 : 1 }] },
      {
        name: 'eis_integrations',
        help: 'Integrations in the app.',
        values: [
          { labels: { kind: 'real' }, value: real.length },
          { labels: { kind: 'simulated' }, value: integrations.length - real.length },
          { labels: { kind: 'published' }, value: real.filter((i) => i.release).length },
          { labels: { kind: 'autopilot_error' }, value: real.filter((i) => i.autopilot?.last?.outcome === 'error').length },
        ],
      },
      {
        name: 'eis_github_calls_last_hour',
        help: 'GitHub REST calls of the last hour, by source; counted="no": answered 304, free.',
        values: callsLastHour().flatMap((c) => [
          { labels: { source: c.source, counted: 'yes' }, value: c.count },
          { labels: { source: c.source, counted: 'no' }, value: c.free },
        ]),
      },
      { name: 'eis_github_quota_remaining', help: 'Calls left before the reset, by quota and token (fingerprint).', values: quota('remaining') },
      { name: 'eis_github_quota_limit', help: 'Size of the quota, by quota and token (fingerprint).', values: quota('limit') },
      { name: 'eis_loop_runs_total', help: 'Passes of each background loop.', type: 'counter', values: loops((l) => l.runs) },
      { name: 'eis_loop_errors_total', help: 'Failed passes of each background loop.', type: 'counter', values: loops((l) => l.errors) },
      { name: 'eis_loop_last_run_timestamp_seconds', help: 'End of the last pass of each background loop.', values: loops((l) => (l.lastAt ? Math.round(l.lastAt / 1000) : NaN)) },
      { name: 'eis_alerts_sent_total', help: 'Alerts sent.', type: 'counter', values: [{ value: alerts.sent }] },
      { name: 'eis_alerts_failed_total', help: 'Alerts that could not be sent.', type: 'counter', values: [{ value: alerts.failed }] },
      { name: 'eis_backup_last_timestamp_seconds', help: 'Last backup of state.json.', values: [{ value: backups.lastAt ? Math.round(backups.lastAt / 1000) : NaN }] },
      { name: 'eis_backup_ok', help: '1 when the last backup went through (or backups are off).', values: [{ value: backups.lastError ? 0 : 1 }] },
    ]);
  }

  Object.assign(app, { alertOutcome, alertQuotas, alerts, backups, health, metrics, runBackup });
}
