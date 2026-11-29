// -----------------------------------------------------------------------------
// Entry point: `node src/index.js`.
// -----------------------------------------------------------------------------

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { GITHUB_CACHE_SAVE_MS } from './github-cache.js';
import { callsLastHour } from './github.js';
import { log, registerSecret, setLogLevel } from './log.js';

try {
  process.loadEnvFile();
} catch {
  // No .env file: the environment (docker compose env_file) is used as-is.
}

let config;
try {
  config = loadConfig();
} catch (err) {
  process.stderr.write(`Configuration refusée : ${err.message}\n`);
  process.exit(1);
}
setLogLevel(config.logLevel);
if (process.env.GITHUB_TOKEN) {
  registerSecret(process.env.GITHUB_TOKEN);
  log.warn('GITHUB_TOKEN dans .env est ignoré : le jeton GitHub se règle seulement dans la page Réglages. Retirez cette ligne de .env.');
}
registerSecret(config.appPassword);

const db = await new Db(config.dataDir).load();
for (const value of Object.values(db.read().secrets)) registerSecret(value);
const app = createApp({ config, db });
await app.auth.init();
await app.claudeSetup.cleanup(); // leftovers of a token generation stopped by a restart
await app.claudeCheck.cleanup(); // same for a token test
await app.runner.recover();
await app.publisher.recover();
await app.resumeBatches(); // batches stopped by a restart go on
app.threads.start(); // watch mode « Issues et pull requests »
app.autopilot.start(); // automatic merge and publication (Réglages)
app.featuresLoop.start(); // « Demander à Claude » queue and « Terminer » follow-up
// Once an hour: who spent the GitHub quota (all tokens), to find what eats the 5 000 calls.
setInterval(() => {
  const calls = callsLastHour();
  if (!calls.length) return;
  const total = calls.reduce((n, c) => n + c.count, 0);
  const free = calls.reduce((n, c) => n + c.free, 0);
  log.info(
    `Appels GitHub de la dernière heure : ${total} comptés, ${free} gratuits (304) — ` +
      calls.map((c) => `${c.source} ${c.count}${c.free ? ` (+${c.free})` : ''}`).join(', '),
  );
}, 3600_000).unref();
// Answers of the conditional GETs saved now and then (and at shutdown): a restart costs no full pass.
setInterval(() => app.githubCache.save(), GITHUB_CACHE_SAVE_MS).unref();
// Downloads the community topic in the background: the first name check is then quick.
app.sources.claims().catch((err) => log.warn(`Sujet du forum non lu : ${err.message}`));

app.server.listen(config.port, config.host, () => {
  log.info(
    `External Integration Studio à l'écoute sur ${config.host}:${config.port}${config.basePath || ''}/` +
      `${config.dryRun ? ' (mode simulation)' : ''}${config.noPassword ? ' (comptes désactivés : NO_PASSWORD=true)' : ' (comptes actifs)'}`,
  );
});

// Read the tracker headers at startup: a format change shows up right away.
app.sources.tracker().then(
  ({ value }) =>
    log.info(`Tracker lu : ${value.ideas.length} idées, ${value.integrations.length} intégrations`),
  (err) => log.error(`Tracker illisible au démarrage : ${err.message}`),
);

function shutdown(signal) {
  log.info(`${signal} reçu, arrêt`);
  // Exit once the server is closed and the GitHub answers are saved (3 s at most).
  const closed = new Promise((resolve) => app.server.close(resolve));
  app.server.closeAllConnections?.();
  Promise.all([closed, app.githubCache.save().catch(() => {})]).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
