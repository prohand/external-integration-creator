// -----------------------------------------------------------------------------
// Application: wires the configuration, the storage, the sources and the
// routes into one node:http server.
// -----------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Cache } from './cache.js';
import { STORE_CATEGORIES } from './categories.js';
import { timingSafeEqual } from 'node:crypto';
import { GitHub, QUOTA_RESOURCES, RESERVE_CALLS, callsLastHour, withSource } from './github.js';
import { Alerts } from './ops/alerts.js';
import { Backups } from './ops/backup.js';
import { Health, prometheusText } from './ops/health.js';
import { GithubCache, tokenFingerprint } from './github-cache.js';
import { checkToken } from './github-check.js';
import { log, registerSecret } from './log.js';
import { checkName } from './launch/checks.js';
import { KEYWORDS_MIN_GLADYS, dockerImage } from './launch/files.js';
import { Runner, channelOf } from './launch/runner.js';
import { OPTIONS, STEPS } from './launch/steps.js';
import { validateLaunch } from './launch/validate.js';
import { autofillFromIdea } from './launch/autofill.js';
import {
  appendToLastPost,
  createPost,
  isConsecutiveLimit,
  currentUser,
  finishUserApiKey,
  revokeUserApiKey,
  searchIntegrationTopics,
  searchTopicMentions,
  startUserApiKey,
} from './sources/forum.js';
import { extractClaims, fetchTopicPosts } from './sources/forum-topic.js';
import { ThreadWatcher } from './live/threads.js';
import { AutoPilot, MAX_FIX_REQUESTS } from './live/autopilot.js';
import {
  claudeMdWithFeatures,
  featuresRequestText,
  releaseBatchMessage,
  reserveBatchMessage,
  updateClaudeArgs,
} from './launch/texts.js';
import { MISS_MS, claudeRunsOf } from './live/dev.js';
import { FINISH_TEXT, MANIFEST as FEATURES_MANIFEST, featuresPending, finishFeatures, readFeatures } from './live/features.js';
import { openThreads } from './live/inbox.js';
import { CLAUDE_WORKFLOW, MAX_PAGES, acceptInvitation, trackingIssue, findCandidates, findShared, importFields, listInvitations } from './live/import.js';
import { sealSecret } from './crypto.js';
import { PUBLISH_STEPS } from './publish/steps.js';
import { fetchStoreIndex } from './sources/store.js';
import { buildBoard, fetchTracker } from './sources/tracker.js';
import { DEFAULT_SETTINGS, loadRepoSettings, publicSettings, saveSettings } from './settings.js';
import { parseReferenceRepo } from './launch/reference.js';
import { Hub } from './sse.js';
import { DevMonitor, devChannel } from './live/monitor.js';
import { AuthService, roleRank } from './auth/service.js';
import { registerAuthRoutes } from './auth/routes.js';
import { ClaudeTokenGenerator } from './claude-setup.js';
import { ClaudeTokenTester } from './claude-check.js';
import {
  ApiError,
  Router,
  clientInfo,
  hostName,
  isHostAllowed,
  readJsonBody,
  send,
  serveStatic,
} from './web.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
// Single source of the version: package.json (bumped by the Release workflow).
export const APP_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Real launches (creating things on GitHub) can be switched off here.
export const REAL_LAUNCH_READY = true;

// Slim card for the browser: only what the dashboard shows.
function card(item) {
  return {
    key: item.key,
    id: item.id ?? null,
    name: item.name,
    status: item.status,
    unknownStatus: item.unknownStatus || undefined,
    reservedLocally: item.reservedLocally || undefined,
    prio: item.prio || undefined,
    categories: item.categories,
    rawCategory: item.rawCategory || undefined,
    access: item.access || undefined,
    noHardware: item.noHardware || undefined,
    docUrl: item.docUrl || undefined,
    repo: item.repo || undefined,
    author: item.author || undefined,
    gladysName: item.gladysName || undefined,
    description: item.description || undefined,
    installs: item.installs || undefined,
    notes: item.notes?.length ? item.notes : undefined,
    source: item.source,
  };
}

export function createApp({ config, db, hub = new Hub(), claudeSteps }) {
  const cache = new Cache(config.cacheTtlMs);
  const shortCache = new Cache(60_000);
  const auth = new AuthService({ config, db });
  const router = new Router();
  // The GitHub token is set on the web page only (Réglages), never in .env.
  // GitHub token: the person's own (Mon compte), else the shared one (Réglages).
  // Work on a launched integration uses the token of whoever launched it.
  const githubToken = () => db.state.secrets?.githubToken || '';
  const githubTokenFor = (userId) => (userId && auth.findUser(userId)?.githubToken) || githubToken();
  const githubSource = (userId) =>
    userId && auth.findUser(userId)?.githubToken ? 'personal' : githubToken() ? 'shared' : null;
  const ownerSettingFor = (userId) => (userId && auth.findUser(userId)?.githubOwner) || db.state.settings?.owner || '';
  // Security: the app only ever reaches repositories named gladys-… (and the official template).
  const gladysOnly = { onlyGladys: true, allowRepos: [`${config.template.owner}/${config.template.repo}`] };
  const ghClients = new Map();
  // Answers of the conditional GETs, kept on disk across restarts.
  const githubCache = new GithubCache(config.dataDir);
  /**
   * GitHub client with the token of a person (null = the shared token). One per
   * person: its conditional GETs (304, free in the quota) serve every loop and page.
   */
  function ghFor(userId) {
    const key = userId ?? '';
    if (!ghClients.has(key)) {
      const client = new GitHub({ apiUrl: config.githubApiUrl, token: () => githubTokenFor(userId), timeoutMs: config.httpTimeoutMs, ...gladysOnly });
      ghClients.set(key, client);
      githubCache.attach(key, client);
    }
    return ghClients.get(key);
  }
  const forgetGithub = () => {
    shortCache.clearPrefix('github:user');
    knownLogins.clear(); // another token: maybe another account
    for (const client of ghClients.values()) client.etags?.clear?.();
  };
  // Claude: the personal token of the person (Mon compte), else the shared one (Réglages).
  const claudeSource = (userId) =>
    auth.findUser(userId)?.claudeToken ? 'personal' : db.state.secrets?.claudeToken ? 'shared' : null;
  const claudeTokenFor = (userId) => auth.findUser(userId)?.claudeToken || db.state.secrets?.claudeToken || '';
  const github = ghFor(null); // shared token

  const sources = {
    tracker: (opts) => cache.get('tracker', () => fetchTracker(config), opts),
    store: (opts) => cache.get('store', () => fetchStoreIndex(config), opts),
    forum: (term) =>
      shortCache.get(`forum:${term.toLowerCase()}`, () => searchIntegrationTopics(config, term)),
    mentions: (term) =>
      shortCache.get(`mentions:${term.toLowerCase()}`, () =>
        searchTopicMentions(config, forumTopicId(), term),
      ),
    // "Je prends X" of the community topic (only the new posts are downloaded).
    claims: () => {
      const id = forumTopicId();
      return shortCache.get(`claims:${id}`, async () => {
        if (!topicPosts.has(id)) topicPosts.set(id, new Map());
        const posts = await fetchTopicPosts(config, id, topicPosts.get(id));
        return extractClaims(posts, { forumUrl: config.forumUrl, topicId: id });
      });
    },
  };
  const topicPosts = new Map(); // topic id -> Map(post id -> post)

  /** Community topic: the list of ideas, where launches are announced in batches. */
  function forumTopicId() {
    return db.state.settings?.forumTopic || loadRepoSettings().forum?.topic_id || 10385;
  }
  const forumTopicUrl = () => `${config.forumUrl}/t/${forumTopicId()}`;

  /** Forum account name of a person (their own "Je prends" do not block them). */
  function forumUserOf(userId) {
    const own = auth.findUser(userId)?.forum?.username;
    if (own) return own;
    return db.state.secrets?.forumUserApiKey ? (db.state.settings?.forumUsername ?? '') : '';
  }

  async function board(opts) {
    const result = await sources.tracker(opts);
    return { result, board: buildBoard(result.value, db.read().reservations) };
  }

  async function dashboard(who, { force = false } = {}) {
    const { result, board: b } = await board({ force });
    if (force) sources.store({ force: true }).catch(() => {});
    const columns = {};
    for (const [name, items] of Object.entries(b.columns)) columns[name] = items.map(card);
    return {
      fetchedAt: new Date(result.fetchedAt).toISOString(),
      stale: result.stale,
      warning: result.error ? `Données en cache : ${result.error.message}` : null,
      counts: b.counts,
      columns,
      hidden: hiddenIdeasOf(who),
    };
  }

  // Ideas a person put aside (« Masquer »: Bluetooth, WebRTC… not for now). Per
  // account, kept in the state: the same list on the phone and on the computer.
  const HIDDEN_MAX = 5000;
  const hiddenIdeasOf = (who) => db.state.hiddenIdeas?.[who.user.id] ?? [];

  /** Target account of a person: their setting, the shared one, else the owner of their token. */
  // `strict`: a GitHub failure (rate limit, token refused…) is thrown with its
  // reason, instead of looking like a missing setting.
  // The last account read for each token: when GitHub does not answer (rate
  // limit…), the filters of « Mes intégrations » keep working with it.
  // Also kept in the state (with a fingerprint of the token, never the token):
  // after a restart (update of the app) while the GitHub limit is reached, the
  // account stays known; without it every repository looked like « mine » and
  // « En collaboration » fell to 0.
  const knownLogins = new Map();
  async function resolveOwner(userId, { strict = false } = {}) {
    const configured = ownerSettingFor(userId);
    if (configured) return configured;
    const token = githubTokenFor(userId);
    if (!token) return null;
    const key = githubSource(userId) === 'personal' ? userId : 'shared';
    // The account of a token does not change: read once (forgotten when a token changes).
    if (knownLogins.has(key)) return knownLogins.get(key);
    const fp = tokenFingerprint(token);
    const saved = db.state.githubLogins?.[key];
    if (saved?.token === fp && saved.login) {
      knownLogins.set(key, saved.login);
      return saved.login;
    }
    try {
      const { value } = await shortCache.get(`github:user:${key}`, () => ghFor(userId).get('/user'));
      knownLogins.set(key, value.login);
      await db.update((state) => {
        state.githubLogins = { ...state.githubLogins, [key]: { login: value.login, token: fp } };
      });
      return value.login;
    } catch (err) {
      if (knownLogins.has(key)) return knownLogins.get(key);
      if (strict) throw new ApiError(502, `Compte GitHub du jeton illisible : ${err.message}`);
      return null;
    }
  }

  const checkDeps = {
    board: async () => (await board()).board,
    storeIndex: async () => (await sources.store()).value,
    forumSearch: async (term) => (await sources.forum(term)).value,
    forumMentions: async (term) => (await sources.mentions(term)).value,
    forumClaims: async () => (await sources.claims()).value,
    github,
  };
  const depsFor = (userId) => ({ ...checkDeps, github: ghFor(userId) });

  const buildContext = async (integ, addLine) => {
      const state = db.read();
      return {
        integ,
        dryRun: Boolean(integ.simulate),
        gh: new GitHub({
          apiUrl: config.githubApiUrl,
          token: () => githubTokenFor(integ.launchedBy?.id),
          timeoutMs: config.httpTimeoutMs,
          dryRun: Boolean(integ.simulate),
          onSimulated: ({ method, path }) => addLine(`Simulation : ${method} ${path}`),
          source: 'lancements et publications',
          ...gladysOnly,
        }),
        config,
        settings: { ...state.settings },
        // The Claude token of whoever launched it (older launches: the shared one).
        secrets: { ...state.secrets, claudeToken: claudeTokenFor(integ.launchedBy?.id) },
        repoSettings: loadRepoSettings(),
        deps: depsFor(integ.launchedBy?.id),
        forumUser: forumUserOf(integ.launchedBy?.id),
        template: config.template,
        log: addLine,
        db,
      };
  };

  const runner = new Runner({ db, hub, context: buildContext });
  // Watch mode « Issues et pull requests »: started by index.js (not in the tests).
  const threads = new ThreadWatcher({ db, ghFor: (integ) => ghFor(integ.launchedBy?.id) });
  const publisher = new Runner({
    db,
    hub,
    context: buildContext,
    steps: PUBLISH_STEPS,
    field: 'publishSteps',
    label: 'Cette publication',
  });
  // One view and one SSE stream for both: launch + publication.
  runner.decorate = (view, integ) => ({ ...view, publish: publisher.summary(integ) });
  publisher.onChange = (id) => runner.publish(id);

  const monitor = new DevMonitor({
    hub,
    ghFor: (integ) => ghFor(integ.launchedBy?.id),
    intervalMs: config.devPollMs,
    findInteg: (id) => db.read().integrations.find((i) => i.id === id) ?? null,
  });

  /** A launched (not simulated) integration with its tracking issue. */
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

  function realInteg(id, { needIssue = true } = {}) {
    const integ = runner.find(id);
    if (integ.simulate) throw new ApiError(409, 'Simulation : il n’y a pas de développement réel à suivre.');
    if (needIssue && !integ.issueNumber) throw new ApiError(409, 'Pas d’issue de suivi pour cette intégration.');
    return integ;
  }

  async function postClaudeMessage(integ, text) {
    const clean = String(text ?? '').trim();
    if (clean.length < 2 || clean.length > 5000) throw new ApiError(400, 'Message vide ou trop long (5000 caractères au plus).');
    const body = /^@claude\b/i.test(clean) ? clean : `@claude ${clean}`;
    if (config.dryRun) return { simulated: true, body };
    const { data } = await ghFor(integ.launchedBy?.id).post(`/repos/${integ.owner}/${integ.repoName}/issues/${integ.issueNumber}/comments`, { body });
    monitor.soon(integ.id);
    return { url: data.html_url, body };
  }

  // --- routes -------------------------------------------------------------------

  router.get('/api/status', async ({ auth: who }) => {
    const state = db.read();
    return {
      version: APP_VERSION,
      dryRun: config.dryRun,
      realLaunch: REAL_LAUNCH_READY,
      githubTokenSet: Boolean(githubTokenFor(who.user.id)),
      githubTokenSource: githubSource(who.user.id),
      owner: await resolveOwner(who.user.id),
      // Last known GitHub quota of this token (null before the first call): { remaining, limit, resetAt }.
      githubQuota: ghFor(who.user.id).quota(),
      // Same for the two other quotas the app uses: GraphQL (files read together) and search.
      githubQuotas: { graphql: ghFor(who.user.id).quota('graphql'), search: ghFor(who.user.id).quota('search') },
      alertsSet: alerts.enabled,
      backup: { keep: config.backupKeep, lastAt: backups.lastAt ? new Date(backups.lastAt).toISOString() : null, error: backups.lastError },
      // Who spent it: calls of the last hour by source (« Fin automatique », « Mes intégrations »…).
      githubCalls: callsLastHour(githubTokenFor(who.user.id)),
      claudeTokenSet: Boolean(claudeTokenFor(who.user.id)),
      claudeTokenSource: claudeSource(who.user.id),
      referenceRepo: state.settings.referenceRepo || '',
      forumTopicUrl: forumTopicUrl(),
      forumAnnounce: state.settings.forumAnnounce ?? DEFAULT_SETTINGS.forumAnnounce,
      forumReady: Boolean(forumOf(who)),
      cacheMinutes: config.cacheTtlMs / 60_000,
      categories: STORE_CATEGORIES,
      options: OPTIONS,
      steps: STEPS.map((s) => ({ id: s.id, title: s.title, essential: Boolean(s.essential), option: s.option ?? null })),
      keywordsMinGladys: KEYWORDS_MIN_GLADYS,
    };
  });

  router.get('/api/dashboard', ({ auth: who }) => dashboard(who));
  // Forces a new download; the previous data stays available if it fails.
  router.post('/api/refresh', ({ auth: who }) => dashboard(who, { force: true }));

  // « Masquer » / « Réafficher » ideas of the dashboard: a personal view, open to viewers too.
  router.put(
    '/api/ideas/hidden',
    async ({ body, auth: who }) => {
      const keys = Array.isArray(body?.keys) ? [...new Set(body.keys.map(String).filter((k) => k && k.length <= 300))] : [];
      if (!keys.length) throw new ApiError(400, 'Aucune idée choisie.');
      const hide = body.hidden !== false;
      return db.update((state) => {
        const all = { ...state.hiddenIdeas };
        const mine = new Set(all[who.user.id] ?? []);
        for (const k of keys) {
          if (hide) mine.add(k);
          else mine.delete(k);
        }
        if (mine.size > HIDDEN_MAX) throw new ApiError(400, `${HIDDEN_MAX} idées masquées au plus.`);
        if (mine.size) all[who.user.id] = [...mine];
        else delete all[who.user.id];
        state.hiddenIdeas = all;
        return { hidden: [...mine] };
      });
    },
    { role: 'viewer' },
  );

  router.get('/api/settings', () => publicSettings(db.read()));

  // Probes the token rights without changing anything (see github-check.js).
  // target 'shared': the shared token (Réglages); otherwise the token this person launches with.
  router.post('/api/github/check', async ({ body, auth: who }) => {
    forgetGithub();
    if (body?.target === 'shared') return checkToken(github, { owner: db.read().settings.owner || null });
    return checkToken(ghFor(who.user.id), { owner: ownerSettingFor(who.user.id) || null });
  });
  /** The reference repository must be readable with the GitHub token. */
  async function checkReference(fullName, userId) {
    if (!githubTokenFor(userId)) return;
    const { status } = await ghFor(userId).request('GET', `/repos/${fullName}`, { allow: [404] }).catch((err) => {
      throw new ApiError(400, `Dépôt de référence ${fullName} : ${err.message}`);
    });
    if (status === 404) {
      throw new ApiError(400, `Dépôt de référence ${fullName} introuvable, ou pas accessible avec le jeton GitHub.`);
    }
  }

  router.put(
    '/api/settings',
    async ({ body, auth: a, client }) => {
      const wanted = body?.referenceRepo === undefined ? '' : parseReferenceRepo(body.referenceRepo);
      if (wanted) await checkReference(wanted, a.user.id);
      const result = await saveSettings(db, body ?? {});
      forgetGithub();
      const audited = { githubToken: 'Jeton GitHub', claudeToken: 'Jeton Claude', alertUrl: 'Adresse des alertes', alertToken: 'Jeton des alertes' };
      for (const name of Object.keys(audited)) {
        if (body?.[name] !== undefined) {
          await auth.audit(`${audited[name]} ${body[name] ? 'modifié' : 'effacé'}`, {
            actor: a.user.username,
            ip: client.ip,
          });
        }
      }
      return result;
    },
    { role: 'admin' },
  );

  // « Envoyer une alerte d’essai »: the service answers, or the reason is said.
  router.post(
    '/api/alerts/test',
    async () => {
      if (!alerts.enabled) throw new ApiError(400, 'Aucune adresse d’alerte réglée : enregistrez-la d’abord.');
      try {
        await alerts.send({ title: 'External Integration Studio', message: 'Alerte d’essai : les alertes arrivent bien ici.' });
      } catch (err) {
        throw new ApiError(502, `Alerte d’essai non envoyée : ${err.message}.`);
      }
      return { ok: true };
    },
    { role: 'admin' },
  );

  // --- forum account (Discourse User API Key, copy/paste: no callback URL) ---
  // PERSONAL: each person connects their own forum account (Mon compte), and
  // the "Je prends" messages they post are in their name. Accounts turned off
  // (NO_PASSWORD): one forum account for the instance, as before.
  const forumOf = (who) => {
    if (!who.virtual) return auth.findUser(who.user.id)?.forum ?? null;
    const sec = db.state.secrets ?? {};
    return sec.forumUserApiKey
      ? { key: sec.forumUserApiKey, clientId: sec.forumClientId, username: db.state.settings?.forumUsername ?? '' }
      : null;
  };
  const forumPendingOf = (who) =>
    who.virtual ? (db.state.secrets?.forumPending ?? null) : (auth.findUser(who.user.id)?.forumPending ?? null);
  const forumView = (who) => ({
    topicUrl: forumTopicUrl(),
    connected: Boolean(forumOf(who)),
    username: forumOf(who)?.username ?? '',
    pending: Boolean(forumPendingOf(who)),
  });

  /** forum / pending: an object to set, null to clear, undefined to keep. */
  async function saveForum(who, { forum, pending }) {
    if (!who.virtual) {
      await auth.updateUser(who.user.id, (u) => {
        if (forum !== undefined) {
          if (forum) u.forum = forum;
          else delete u.forum;
        }
        if (pending !== undefined) {
          if (pending) u.forumPending = pending;
          else delete u.forumPending;
        }
      });
      return;
    }
    await db.update((s) => {
      if (forum !== undefined) {
        if (forum) {
          s.secrets.forumUserApiKey = forum.key;
          s.secrets.forumClientId = forum.clientId;
          s.settings.forumUsername = forum.username;
        } else {
          delete s.secrets.forumUserApiKey;
          delete s.secrets.forumClientId;
          s.settings.forumUsername = '';
        }
      }
      if (pending !== undefined) {
        if (pending) s.secrets.forumPending = pending;
        else delete s.secrets.forumPending;
      }
    });
  }

  router.get('/api/forum/account', ({ auth: who }) => forumView(who));

  router.post('/api/forum/connect', async ({ auth: who }) => {
    const { pending, url } = startUserApiKey(config);
    await saveForum(who, { pending });
    return { url };
  });

  router.post('/api/forum/complete', async ({ body, auth: who, client }) => {
    const pending = forumPendingOf(who);
    if (!pending) throw new ApiError(409, 'Aucune connexion en cours : cliquez d’abord sur « Ouvrir le forum ».');
    let key;
    try {
      key = finishUserApiKey(pending, body?.payload);
    } catch (err) {
      throw new ApiError(400, err.message);
    }
    registerSecret(key);
    const username = await currentUser(config, { key, clientId: pending.clientId });
    await saveForum(who, { forum: { key, clientId: pending.clientId, username: username ?? '' }, pending: null });
    if (!who.virtual) auth.audit(`Compte du forum connecté (${username ?? '?'})`, { actor: who.user.username, ip: client.ip });
    return forumView(who);
  });

  router.post('/api/forum/disconnect', async ({ auth: who, client }) => {
    const forum = forumOf(who);
    if (forum) {
      await revokeUserApiKey(config, { key: forum.key, clientId: forum.clientId }).catch((err) =>
        log.warn(`Révocation de la clé du forum impossible : ${err.message}`),
      );
    }
    await saveForum(who, { forum: null, pending: null });
    if (!who.virtual) auth.audit('Compte du forum déconnecté', { actor: who.user.username, ip: client.ip });
    return forumView(who);
  });

  // --- batched announcements in the community topic ---
  // "reserve": "Je prends :" after a launch; "release": "sorties" after a publication.
  const BATCHES = {
    reserve: {
      pending: (state) => state.integrations.filter((i) => !i.simulate && i.forum?.queuedAt && !i.forum?.announced),
      message: reserveBatchMessage,
      mark: (integ, post) => {
        integ.forum = { ...integ.forum, announced: post };
        integ.links = { ...integ.links, forum: post.url };
      },
    },
    release: {
      pending: (state) =>
        state.integrations.filter(
          (i) => !i.simulate && i.release && i.forum?.releaseQueuedAt && i.forum?.released?.version !== i.release.version,
        ),
      message: releaseBatchMessage,
      mark: (integ, post) => {
        integ.forum = { ...integ.forum, released: { ...post, version: integ.release.version } };
      },
    },
  };

  router.get('/api/forum/batch', ({ auth: who }) => {
    const state = db.read();
    const out = {
      topicUrl: forumTopicUrl(),
      connected: Boolean(forumOf(who)),
      forumUsername: forumOf(who)?.username ?? '',
      dryRun: config.dryRun,
    };
    for (const [kind, batch] of Object.entries(BATCHES)) {
      const pending = batch.pending(state);
      out[kind] = {
        pending: pending.map((i) => ({ id: i.id, displayName: i.displayName, repo: `${i.owner}/${i.repoName}` })),
        message: pending.length ? batch.message(pending) : '',
      };
    }
    return out;
  });

  router.post('/api/forum/batch', async ({ body, auth: who }) => {
    const kind = body?.kind ?? 'reserve';
    const batch = BATCHES[kind];
    if (!batch) throw new ApiError(400, 'Type de message inconnu.');
    const state = db.read();
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    const chosen = batch.pending(state).filter((i) => ids.includes(i.id));
    if (!chosen.length) throw new ApiError(400, 'Aucune intégration à annoncer.');
    const raw = String(body?.raw ?? '').trim();
    if (raw.length < 10 || raw.length > 20_000) throw new ApiError(400, 'Message vide ou trop long.');
    return postAnnouncement(who, kind, chosen, raw);
  });

  async function findIdea(key) {
    const { board: b } = await board();
    return Object.values(b.columns)
      .flat()
      .find((i) => i.key === key);
  }

  router.get('/api/prefill', async ({ query, auth: who }) => {
    const idea = await findIdea(query.get('idea') ?? '');
    const owner = await resolveOwner(who.user.id);
    const filled = idea
      ? autofillFromIdea(idea)
      : { displayName: '', repoName: '', categories: [], description: { fr: '', en: '', de: '', es: '' }, keywords: [], spec: '' };
    return { ...filled, idea: idea ? card(idea) : null, owner };
  });

  router.get('/api/check-name', async ({ query, auth: who }) => {
    const displayName = String(query.get('displayName') ?? '').trim();
    const repoName = String(query.get('repoName') ?? '').trim();
    if (!displayName && !repoName) throw new ApiError(400, 'Nom manquant.');
    const owner = await resolveOwner(who.user.id);
    const report = await checkName(
      { displayName, repoName, owner, ideaKey: query.get('ideaKey'), forumUser: forumOf(who)?.username ?? '' },
      depsFor(who.user.id),
    );
    return {
      ...report,
      owner,
      repoUrl: owner ? `https://github.com/${owner}/${repoName}` : null,
      image: owner ? dockerImage(owner, repoName, '1.0.0') : null,
    };
  });

  router.get('/api/launches', () =>
    db
      .read()
      .integrations.map((i) => runner.view(i))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ steps, publishSteps, stepList, ...rest }) => ({ ...rest, publish: { status: rest.publish?.status ?? null } })),
  );

  // One click: everything filled from the tracker idea.
  router.post('/api/launches/quick', async ({ body, auth: who }) => {
    const idea = await findIdea(String(body?.ideaKey ?? ''));
    if (!idea) throw new ApiError(404, 'Idée introuvable dans le tracker.');
    if (idea.bucket !== 'free') throw new ApiError(409, `« ${idea.name} » n’est plus libre (${idea.status}).`);
    return startLaunch(validateLaunch({ ...autofillFromIdea(idea), simulate: body?.simulate === true }), who);
  });

  router.post('/api/launches', ({ body, auth: who }) => startLaunch(validateLaunch(body ?? {}), who));

  async function startLaunch(request, who) {
    const fields = await prepareLaunch(request, who);
    const announce = willAnnounce([fields], who);
    if (announce) await checkBeforeAnnounce([fields], who);
    const integ = await runner.create(fields);
    if (announce) {
      const forum = await announceReserve([integ.id], who);
      if (forum?.status !== 'posted') log.warn(`Annonce « Je prends » de ${integ.displayName} : ${forum?.message}`);
    }
    runner.start(integ.id);
    return runner.view(runner.find(integ.id));
  }

  // --- forum announcements, automatic mode (Réglages → Forum) -----------------------------
  const forumAuto = () => (db.state.settings?.forumAnnounce ?? DEFAULT_SETTINGS.forumAnnounce) === 'auto';
  const whoLaunched = (launchedBy) => ({
    virtual: launchedBy?.virtual ?? auth.disabled,
    user: { id: launchedBy?.id, username: launchedBy?.username },
  });

  /** « Je prends » before the launches: automatic mode, real launches with the forum option. */
  const willAnnounce = (fieldsList, { force } = {}) =>
    (force ?? forumAuto()) && fieldsList.some((f) => !f.simulate && f.actions?.forum !== false);

  /** The names are checked first: never announce an integration that is already taken. */
  async function checkBeforeAnnounce(fieldsList, who) {
    const problems = [];
    for (const f of fieldsList) {
      const report = await checkName(
        { displayName: f.displayName, repoName: f.repoName, owner: f.owner, ideaKey: f.ideaKey, forumUser: forumOf(who)?.username ?? '' },
        depsFor(who.user.id),
      );
      const taken = report.checks.filter((c) => c.ok === false);
      if (taken.length) problems.push(`${f.displayName} : ${taken.map((c) => `${c.label} (${c.message})`).join(' ; ')}`);
    }
    if (problems.length) throw new ApiError(409, `Nom déjà pris, rien n’a été lancé ni annoncé. ${problems.join(' — ')}`);
  }

  /** Posts one « Je prends : » for these launches (before they run). */
  async function announceReserve(ids, who) {
    const chosen = db.read().integrations.filter((i) => ids.includes(i.id) && !i.simulate && i.actions?.forum !== false);
    if (!chosen.length) return { status: 'nothing', message: 'Rien à annoncer.' };
    if (!forumOf(who)) {
      return { status: 'pending', message: 'Compte du forum non connecté : le message « Je prends » est à poster depuis « Mes intégrations ».' };
    }
    try {
      const post = await postAnnouncement(who, 'reserve', chosen, reserveBatchMessage(chosen));
      return { status: 'posted', count: chosen.length, ...post };
    } catch (err) {
      return { status: 'error', message: `Message du forum non posté : ${err.message} (à poster depuis « Mes intégrations »).` };
    }
  }

  /**
   * « sorties » after a publication (automatic mode): the published integrations of
   * this person not announced yet, in one message. A batch waits until all its
   * launched integrations are published.
   */
  async function announceReleases(integId) {
    if (!forumAuto() || config.dryRun) return null;
    const state = db.read();
    const integ = state.integrations.find((i) => i.id === integId);
    if (!integ?.release) return null;
    const ready = BATCHES.release.pending(state).filter((i) => {
      if (i.launchedBy?.id !== integ.launchedBy?.id) return false;
      // Updates asked together (« Demander à Claude » / « Terminer » in batch): one message for the whole batch.
      const updates = i.updateBatchId ? (state.updateBatches ?? []).find((b) => b.id === i.updateBatchId) : null;
      if (updates && !updates.done && !updateBatchSettled(state, updates)) return false;
      if (!i.batchId) return true;
      const batch = (state.batches ?? []).find((b) => b.id === i.batchId);
      return state.integrations
        .filter((m) => batch?.ids.includes(m.id) && !m.simulate && m.repoCreated)
        .every((m) => m.release && m.forum?.releaseQueuedAt);
    });
    if (!ready.length) return null;
    const who = whoLaunched(integ.launchedBy);
    if (!forumOf(who)) {
      log.warn('Annonce « sorties » : compte du forum non connecté, à poster depuis « Mes intégrations ».');
      return null;
    }
    try {
      return await postAnnouncement(who, 'release', ready, releaseBatchMessage(ready));
    } catch (err) {
      log.warn(`Annonce « sorties » non postée : ${err.message}`);
      return null;
    }
  }
  // --- updates asked in batch: announced together once every one of them is out (or given up) ---
  const UPDATE_BATCH_MAX_WAIT_MS = 3 * 24 * 3600_000;
  const GIVEN_UP = ['claude-stopped', 'publish-error', 'not-asked'];

  function updateMemberSettled(m, batch) {
    if (m.release?.at && m.release.at > batch.at) return true; // new version out
    if (!m.featuresQueued && !m.featuresRequest) return true; // nothing asked
    if (m.featuresQueueError) return true; // request not sent
    const last = m.featuresFinish?.last;
    if (last && GIVEN_UP.includes(last.outcome)) return true;
    // Claude finished without pushing anything, an hour after the request.
    if (last?.outcome === 'nothing' && m.featuresRequest && Date.now() - new Date(m.featuresRequest.at).getTime() > 3600_000) return true;
    if (publisher.summary(m).status === 'error' && !publisher.active.has(m.id) && String(m.publishAttempt?.startedAt ?? '') > batch.at) return true;
    return false;
  }

  function updateBatchSettled(state, batch) {
    if (Date.now() - new Date(batch.at).getTime() > UPDATE_BATCH_MAX_WAIT_MS) return true;
    return state.integrations.filter((m) => batch.ids.includes(m.id)).every((m) => updateMemberSettled(m, batch));
  }

  /** Several integrations updated together: one forum message for all of them. */
  async function groupUpdates(ids) {
    if (ids.length < 2) return null;
    const state = db.read();
    const current = state.integrations.filter((i) => ids.includes(i.id)).map((i) => i.updateBatchId);
    const same = current[0] && current.every((b) => b === current[0]) && (state.updateBatches ?? []).find((b) => b.id === current[0] && !b.done);
    if (same && same.ids.length === ids.length) return same.id;
    const batch = { id: randomUUID(), ids: [...ids], at: new Date().toISOString() };
    await db.update((st) => {
      st.updateBatches = [...(st.updateBatches ?? []), batch].slice(-50);
      for (const integ of st.integrations.filter((i) => ids.includes(i.id))) integ.updateBatchId = batch.id;
    });
    return batch.id;
  }

  /** Settled update batches: their message posted (automatic mode), then closed. */
  async function announceUpdateBatches() {
    for (const batch of (db.read().updateBatches ?? []).filter((b) => !b.done)) {
      const state = db.read();
      if (!updateBatchSettled(state, batch)) continue;
      const pending = BATCHES.release.pending(state).filter((i) => batch.ids.includes(i.id));
      if (pending.length && forumAuto() && !config.dryRun) await announceReleases(pending[0].id);
      const left = BATCHES.release.pending(db.read()).filter((i) => batch.ids.includes(i.id));
      // Closed once announced; in manual mode the message is posted from « Mes intégrations ».
      if (!left.length || !forumAuto()) {
        await db.update((st) => {
          const target = (st.updateBatches ?? []).find((b) => b.id === batch.id);
          if (target) target.done = new Date().toISOString();
        });
      }
    }
  }

  const publishThenAnnounce = (promise, id) =>
    promise.then(() => announceReleases(id)).catch((err) => log.warn(`Annonce « sorties » : ${err.message}`));

  /** Every check of a launch, without writing anything: the fields of the new launch. */
  async function prepareLaunch(request, who) {
    const simulate = config.dryRun || request.simulate;
    if (!simulate && !REAL_LAUNCH_READY) {
      throw new ApiError(501, 'Le lancement réel arrive à la phase 3 : cochez « Simulation » pour l’instant.');
    }
    if (!simulate && !githubTokenFor(who.user.id)) {
      throw new ApiError(400, 'Aucun jeton GitHub : collez le vôtre dans « Mon compte », ou un jeton commun dans « Réglages ».');
    }
    const owner = (await resolveOwner(who.user.id, { strict: !simulate })) ?? (simulate ? 'votre-compte' : null);
    if (!owner) throw new ApiError(400, 'Réglez le compte ou l’organisation GitHub cible (Mon compte ou Réglages).');

    const state = db.read();
    const clash = state.integrations.find(
      (i) => !i.simulate && !simulate && i.owner.toLowerCase() === owner.toLowerCase() && i.repoName.toLowerCase() === request.repoName.toLowerCase(),
    );
    if (clash) throw new ApiError(409, `Ce dépôt a déjà été lancé depuis cette appli (${clash.displayName}).`);

    const referenceRepo = request.referenceRepo ?? (state.settings.referenceRepo || '');
    if (referenceRepo && !simulate) await checkReference(referenceRepo, who.user.id);
    return {
      ...request,
      referenceRepo,
      simulate,
      owner,
      claude: request.actions.claude && Boolean(claudeTokenFor(who.user.id)),
      launchedBy: { id: who.user.id, username: who.user.username, virtual: Boolean(who.virtual) },
      claudeTokenSource: request.actions.claude ? claudeSource(who.user.id) : null,
      githubTokenSource: githubSource(who.user.id),
      ...claudeOptions(),
    };
  }

  // --- batches: several ideas launched one after the other, then ONE forum message ---
  const BATCH_MAX = 10;
  const findBatch = (id) => {
    const batch = (db.read().batches ?? []).find((b) => b.id === id);
    if (!batch) throw new ApiError(404, 'Lot introuvable.');
    return batch;
  };
  const patchBatch = (id, changes) =>
    db.update((s) => {
      const batch = (s.batches ?? []).find((b) => b.id === id);
      if (batch) Object.assign(batch, changes);
    });
  const neverStarted = (integ) => Object.values(integ.steps ?? {}).every((step) => step.status === 'todo');

  function batchView(batch) {
    const integrations = db.read().integrations;
    return {
      ...batch,
      launches: batch.ids.map((id) => {
        const integ = integrations.find((i) => i.id === id);
        if (!integ) return { id, displayName: '(oubliée)', status: 'gone' };
        const { status, stepList } = runner.summary(integ);
        const failed = stepList.find((st) => st.status === 'error');
        return {
          id,
          displayName: integ.displayName,
          repo: `${integ.owner}/${integ.repoName}`,
          status: neverStarted(integ) && !runner.active.has(id) ? 'waiting' : status,
          message: failed ? `${failed.title} : ${failed.message}` : null,
          // What comes after the launch (development, publication), for the badge.
          publish: { status: publisher.summary(integ).status },
          release: integ.release ? { version: integ.release.version } : null,
          simulate: Boolean(integ.simulate),
        };
      }),
    };
  }

  /** Posts a batched announcement with the person's forum account. */
  async function postAnnouncement(who, kind, chosen, raw) {
    const batch = BATCHES[kind];
    const forum = forumOf(who);
    if (!forum) throw new ApiError(400, 'Connectez d’abord votre compte du forum (page Mon compte).');
    if (config.dryRun) return { simulated: true, count: chosen.length };
    const auth = { key: forum.key, clientId: forum.clientId };
    const post = await createPost(config, auth, { topicId: forumTopicId(), raw }).catch((err) => {
      // 4th reply in a row: added to the end of our own last reply, as the forum asks.
      if (!isConsecutiveLimit(err)) throw err;
      return appendToLastPost(config, auth, { topicId: forumTopicId(), raw, username: forum.username });
    });
    const announced = { postNumber: post.postNumber, url: post.url, at: new Date().toISOString(), ...(post.edited ? { edited: true } : {}) };
    await db.update((s) => {
      for (const integ of s.integrations) {
        if (chosen.some((c) => c.id === integ.id)) batch.mark(integ, announced);
      }
    });
    shortCache.clear();
    return { ...announced, count: chosen.length };
  }

  /** The launches of a batch, one after the other, then the forum message. */
  async function runBatch(id) {
    for (const integId of findBatch(id).ids) {
      let integ;
      try {
        integ = runner.find(integId);
      } catch {
        continue; // forgotten meanwhile
      }
      if (!neverStarted(integ) || runner.active.has(integId)) continue;
      await runner.start(integId);
    }
    // The « Je prends » was posted before the launches (see POST /api/batches).
    await patchBatch(id, { status: 'done', finishedAt: new Date().toISOString() });
    log.info(`Lot ${id} terminé`);
  }

  /** After a restart: the batches still running go on with the launches never started. */
  async function resumeBatches() {
    for (const batch of db.read().batches ?? []) {
      if (batch.status === 'running') runBatch(batch.id).catch((err) => log.error(`Lot ${batch.id} interrompu`, { error: err.message }));
    }
  }

  router.post('/api/batches', async ({ body, auth: who }) => {
    const keys = [...new Set((Array.isArray(body?.ideaKeys) ? body.ideaKeys : []).map(String))];
    if (keys.length < 2 || keys.length > BATCH_MAX) throw new ApiError(400, `Choisissez de 2 à ${BATCH_MAX} idées.`);
    const simulate = config.dryRun || body?.simulate === true;
    // The batch checkbox (default: the Réglages mode) decides the « Je prends » before the launches.
    const announceWanted = body?.announce === undefined ? forumAuto() : body.announce !== false;
    const actions = { claude: body?.claude !== false, forum: true };

    // Everything is checked first: nothing is created if one idea is not ready.
    const prepared = [];
    for (const key of keys) {
      const idea = await findIdea(key);
      if (!idea) throw new ApiError(404, `Idée introuvable dans le tracker : ${key}.`);
      if (idea.bucket !== 'free') throw new ApiError(409, `« ${idea.name} » n’est plus libre (${idea.status}).`);
      const request = validateLaunch({ ...autofillFromIdea(idea), simulate, actions });
      prepared.push(await prepareLaunch(request, who));
    }
    const repos = prepared.map((f) => f.repoName.toLowerCase());
    const twice = repos.find((r, i) => repos.indexOf(r) !== i);
    if (twice) throw new ApiError(409, `Deux idées donnent le même dépôt (${twice}) : lancez-les séparément.`);
    const announce = willAnnounce(prepared, { force: announceWanted });
    if (announce) await checkBeforeAnnounce(prepared, who);

    const batch = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      launchedBy: { id: who.user.id, username: who.user.username, virtual: Boolean(who.virtual) },
      virtual: Boolean(who.virtual),
      simulate,
      announce,
      status: 'running',
      ids: [],
      forum: null,
    };
    for (const fields of prepared) batch.ids.push((await runner.create({ ...fields, batchId: batch.id })).id);
    if (announce) batch.forum = await announceReserve(batch.ids, who);
    await db.update((s) => {
      s.batches = [...(s.batches ?? []), batch].slice(-50);
    });
    runBatch(batch.id).catch((err) => log.error(`Lot ${batch.id} interrompu`, { error: err.message }));
    return batchView(findBatch(batch.id));
  });

  router.get('/api/batches', () => (db.read().batches ?? []).slice(-10).reverse().map(batchView));
  router.get('/api/batches/:id', ({ params }) => batchView(findBatch(params.id)));

  // --- reminder: « Security alerts » to turn on by hand (Watch → Custom), no API for it ---
  // Imported repositories existed before: their Watch is already set by their owner.
  const needsWatchReminder = (i) => !i.simulate && i.repoCreated && !i.watchManual && !i.imported;
  router.get('/api/watch-reminders', () =>
    db
      .read()
      .integrations.filter(needsWatchReminder)
      .map((i) => ({ id: i.id, displayName: i.displayName, repo: `${i.owner}/${i.repoName}`, url: `https://github.com/${i.owner}/${i.repoName}`, createdAt: i.createdAt })),
  );
  router.post('/api/watch-reminders/done', async ({ body }) => {
    const all = body?.all === true;
    const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
    if (!all && !ids.length) throw new ApiError(400, 'Aucun dépôt choisi.');
    let count = 0;
    await db.update((s) => {
      for (const integ of s.integrations) {
        if (needsWatchReminder(integ) && (all || ids.includes(integ.id))) {
          integ.watchManual = { doneAt: new Date().toISOString() };
          count += 1;
        }
      }
    });
    return { count };
  });

  router.get('/api/launches/:id', ({ params }) => runner.view(runner.find(params.id)));

  router.get('/api/launches/:id/events', ({ req, res, params }) => {
    const integ = runner.view(runner.find(params.id));
    hub.open(req, res, channelOf(params.id), [{ event: 'launch', data: integ }]);
  });

  router.post('/api/launches/:id/steps/:step/retry', ({ params }) => {
    runner.retry(params.id, params.step);
    return runner.view(runner.find(params.id));
  });

  // --- publication ("Publier") ---
  router.post('/api/launches/:id/publish', async ({ params }) => {
    await startPublication(realInteg(params.id, { needIssue: false }));
    return runner.view(runner.find(params.id));
  });

  /** Turns, model and effort of Claude for the repositories: Réglages, else config/repo-settings.json. */
  function claudeOptions() {
    const settings = db.state.settings ?? {};
    const repoSettings = loadRepoSettings();
    return {
      maxTurns: settings.claudeMaxTurns ?? repoSettings.claude?.max_turns ?? 100,
      claudeModel: settings.claudeModel || repoSettings.claude?.model || '',
      claudeEffort: settings.claudeEffort || repoSettings.claude?.effort || '',
    };
  }

  /** Turns on « Allow GitHub Actions to create and approve pull requests »; a result line, or null when already on. */
  async function allowActionsPrs(gh, repo) {
    try {
      const current = await gh.get(`/repos/${repo}/actions/permissions/workflow`);
      if (current?.can_approve_pull_request_reviews === true) return null;
      await gh.put(`/repos/${repo}/actions/permissions/workflow`, {
        default_workflow_permissions: current?.default_workflow_permissions ?? 'read',
        can_approve_pull_request_reviews: true,
      });
      return { repo, status: 'updated', message: 'les Actions peuvent maintenant ouvrir les pull requests de Claude' };
    } catch (err) {
      return { repo, status: 'error', message: `pull requests de Claude toujours bloquées : ${err.message}` };
    }
  }

  // Réglages → « Appliquer aux dépôts déjà lancés »: their claude.yml gets the current
  // turns, model and effort (one commit per repository, with the launcher's token).
  router.post(
    '/api/settings/claude/apply',
    async () => {
      if (config.dryRun) throw new ApiError(409, 'Mode simulation (DRY_RUN) : rien n’est modifié sur GitHub.');
      const options = claudeOptions();
      const path = '.github/workflows/claude.yml';
      const results = [];
      for (const integ of db.read().integrations.filter((i) => !i.simulate && i.repoCreated && i.claude)) {
        const repo = `${integ.owner}/${integ.repoName}`;
        const gh = ghFor(integ.launchedBy?.id);
        try {
          const branch = integ.defaultBranch || 'main';
          // Claude opens its pull requests itself: « Allow GitHub Actions to create and
          // approve pull requests » on (it was copied off from some reference repositories).
          const prs = await allowActionsPrs(gh, repo);
          if (prs) results.push(prs);
          const { status, data } = await gh.request(
            'GET',
            `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`,
            { allow: [404] },
          );
          if (status === 404) {
            results.push({ repo, status: 'skipped', message: 'pas de claude.yml' });
            continue;
          }
          const current = Buffer.from(data.content ?? '', 'base64').toString('utf8');
          const next = updateClaudeArgs(current, { maxTurns: options.maxTurns, model: options.claudeModel, effort: options.claudeEffort });
          if (next === null) {
            results.push({ repo, status: 'skipped', message: 'claude.yml modifié à la main (pas de --max-turns)' });
            continue;
          }
          if (next === current) {
            results.push({ repo, status: 'unchanged', message: 'déjà à jour' });
            continue;
          }
          await gh.put(`/repos/${repo}/contents/${path}`, {
            message: `chore(claude): ${options.maxTurns} tours${options.claudeModel ? `, modèle ${options.claudeModel}` : ''}${options.claudeEffort ? `, effort ${options.claudeEffort}` : ''}`,
            content: Buffer.from(next).toString('base64'),
            sha: data.sha,
            branch,
          });
          await db.update((s) => {
            const target = s.integrations.find((i) => i.id === integ.id);
            if (target) Object.assign(target, options);
          });
          results.push({ repo, status: 'updated', message: 'claude.yml mis à jour' });
        } catch (err) {
          results.push({ repo, status: 'error', message: err.message });
        }
      }
      return { options, results };
    },
    { role: 'admin' },
  );

  /** « Publier » (button, or automatic once the pull request is merged). */
  async function startPublication(integ) {
    if (runner.active.has(integ.id)) throw new ApiError(409, 'Le lancement est encore en cours.');
    if (publisher.active.has(integ.id)) throw new ApiError(409, 'La publication est déjà en cours.');
    const launch = runner.summary(integ).status;
    if (!['done', 'warning'].includes(launch)) {
      throw new ApiError(409, 'Le lancement doit être terminé avant de publier (voir les étapes en erreur).');
    }
    if (!githubTokenFor(integ.launchedBy?.id)) throw new ApiError(400, 'Aucun jeton GitHub réglé (Mon compte de la personne qui a lancé, ou Réglages).');
    if (config.dryRun) throw new ApiError(409, 'Mode simulation (DRY_RUN) : la publication est désactivée.');
    // How the previous publication ended: a new version without any new commit is refused after a success only.
    const summary = publisher.summary(integ);
    // Stopped at the first step (nothing published, e.g. « rien de nouveau »): the state before it still counts.
    const stoppedFirst = summary.status === 'error' && summary.stepList.find((st) => st.status === 'error')?.id === 'pub-ready';
    const previous = integ.release ? (stoppedFirst ? integ.publishAttempt?.previous ?? null : summary.status) : null;
    await publisher.reset(integ.id, { publishAttempt: { startedAt: new Date().toISOString(), previous } });
    publishThenAnnounce(publisher.start(integ.id), integ.id);
  }

  router.post('/api/launches/:id/publish/:step/retry', ({ params }) => {
    publishThenAnnounce(publisher.retry(params.id, params.step), params.id);
    return runner.view(runner.find(params.id));
  });

  // --- live development follow-up ---
  router.get('/api/launches/:id/dev', ({ params }) => monitor.latest(runner.find(params.id).id));

  router.get('/api/launches/:id/dev/events', ({ req, res, params }) => {
    const id = runner.find(params.id).id;
    const last = monitor.last.get(id)?.snap;
    hub.open(req, res, devChannel(id), last ? [{ event: 'dev', data: last }] : []);
  });

  router.post('/api/launches/:id/dev/message', ({ params, body }) =>
    postClaudeMessage(realInteg(params.id), body?.text),
  );

  // "Relancer Claude": a message adapted to what went wrong.
  router.post('/api/launches/:id/dev/retry', async ({ params }) => {
    const integ = realInteg(params.id);
    const snap = await monitor.latest(integ.id);
    const tests = snap?.alerts?.find((a) => a.kind === 'tests');
    const text = tests
      ? `La CI échoue sur ta branche (${tests.url}) : ${tests.message} Corrige le problème, relance npm test, npm run lint et npm run format:check, puis pousse.`
      : 'Reprends le travail là où tu t’es arrêté (la dernière exécution s’est arrêtée avant la fin).';
    return postClaudeMessage(integ, text);
  });

  // Opens the pull request of Claude's branch with the user's token (its CI then runs).
  router.post('/api/launches/:id/dev/pr', async ({ params }) => {
    const integ = realInteg(params.id, { needIssue: false });
    const snap = await monitor.poll(integ.id);
    if (!snap?.branch) throw new ApiError(409, 'Aucune branche de travail trouvée.');
    if (snap.pr && snap.pr.state === 'open') return { url: snap.pr.url, number: snap.pr.number, existing: true };
    if (config.dryRun) return { simulated: true };
    return openClaudePr(integ, snap);
  });

  /** Pull request of Claude's branch, opened with the launcher's token (its CI then runs). */
  async function openClaudePr(integ, snap, title = `${integ.displayName} : première version`) {
    const { data } = await ghFor(integ.launchedBy?.id).post(`/repos/${integ.owner}/${integ.repoName}/pulls`, {
      title,
      head: snap.branch,
      base: integ.defaultBranch || 'main',
      body: `${integ.issueNumber ? `Closes #${integ.issueNumber}\n\n` : ''}Pull request ouverte par External Integration Studio.`,
    });
    monitor.soon(integ.id, 1000);
    return { url: data.html_url, number: data.number };
  }

  // --- scene triggers, scene actions and widgets (« Mes intégrations ») ---
  // Read from each repository's manifest (Claude's open pull request first).
  // 15 minutes: 120 repositories read again at each visit cost hundreds of GitHub calls (« Actualiser » forces it).
  const featuresCache = new Cache(15 * 60_000);
  const featuresOf = (integ, { baseManifest, ...opts } = {}) =>
    featuresCache.get(`features:${integ.id}`, () => readFeatures(ghFor(integ.launchedBy?.id), integ, { baseManifest }), opts);
  /**
   * Manifests (default branch) of `list`, read together: one GraphQL call for 20
   * repositories instead of one REST call each. Map: id -> text, or null (no manifest);
   * no entry when not known (read alone, as before). In the same call: whether
   * each repository has claude.yml (see refreshClaude).
   */
  async function baseManifests(list) {
    const found = new Map();
    const byClient = new Map();
    for (const integ of list) {
      const gh = ghFor(integ.launchedBy?.id);
      if (!byClient.has(gh)) byClient.set(gh, []);
      byClient.get(gh).push(integ);
    }
    for (const [gh, group] of byClient) {
      if (!gh.token) continue;
      const texts = await gh
        .readFiles(
          group.flatMap((i) =>
            [FEATURES_MANIFEST, CLAUDE_WORKFLOW].map((path) => ({ owner: i.owner, repo: i.repoName, path, ref: i.defaultBranch || 'main' })),
          ),
        )
        .catch(() => []);
      const changed = [];
      group.forEach((integ, n) => {
        if (texts[2 * n] !== undefined) found.set(integ.id, texts[2 * n]);
        const yml = texts[2 * n + 1];
        if (yml !== undefined && Boolean(integ.claude) !== (yml !== null)) changed.push([integ, yml !== null]);
      });
      await refreshClaude(gh, changed);
    }
    return found;
  }

  /**
   * claude.yml added to (or removed from) a repository since its import or its
   * launch: « Claude sur le dépôt » follows, and the tracking issue of the
   * requests to Claude is found or created.
   */
  async function refreshClaude(gh, changed) {
    for (const [integ, claude] of changed) {
      if (runner.active.has(integ.id)) continue; // launch running: claude.yml is being written
      let issue = null;
      if (claude && !integ.issueNumber) {
        issue = await trackingIssue(gh, integ.owner, integ.repoName).catch((err) => {
          log.warn(`${integ.owner}/${integ.repoName} : issue de suivi non créée (${err.message})`);
          return null;
        });
      }
      await patchInteg(integ.id, (target) => {
        target.claude = claude;
        if (issue) {
          target.issueNumber = issue.number;
          target.links = { ...target.links, issue: issue.url };
        }
      });
      Object.assign(integ, { claude, ...(issue ? { issueNumber: issue.number } : {}) });
      log.info(`${integ.owner}/${integ.repoName} : ${claude ? 'claude.yml trouvé, Claude activé' : 'plus de claude.yml, Claude désactivé'}`);
    }
  }
  /** GitHub answers 404 for the repository of `integ`: deleted (or no longer reachable with the token). */
  const repoGone = async (integ) => {
    // Remembered 10 minutes: a deleted repository is not asked again at each visit.
    const { status } = await ghFor(integ.launchedBy?.id).request('GET', `/repos/${integ.owner}/${integ.repoName}`, { allow: [404], missFor: MISS_MS });
    return status === 404;
  };

  const queueView = (integ) => ({
    queued: integ.featuresQueued ?? null,
    queueError: integ.featuresQueueError ?? null,
    follow: Boolean(integ.featuresFinish?.follow),
  });

  router.get('/api/features', async ({ query }) => {
    const force = query.get('force') === '1';
    const list = db.read().integrations.filter((i) => !i.simulate && i.repoCreated);
    const out = {};
    // « Actualiser »: what was not found a moment ago is asked again.
    if (force) for (const integ of list) ghFor(integ.launchedBy?.id).forgetMissing(`/repos/${integ.owner}/${integ.repoName}`);
    // Only those to read again (the others are still in the 15 minutes cache).
    const manifests = await withSource('Mes intégrations', () =>
      baseManifests(list.filter((i) => force || !featuresCache.fresh(`features:${i.id}`))),
    );
    // Read again: « Claude sur le dépôt » may have changed just above.
    const queue = db.read().integrations.filter((i) => !i.simulate && i.repoCreated);
    const worker = async () => {
      for (let integ = queue.shift(); integ; integ = queue.shift()) {
        const request = integ.featuresRequest ? { ...integ.featuresRequest, pending: featuresPending(integ) } : null;
        try {
          const { value, stale, error } = await featuresOf(integ, { force, baseManifest: manifests.get(integ.id) });
          out[integ.id] = { ...value, request, ...queueView(integ), finish: finishView(integ), warning: stale ? error.message : null };
        } catch (err) {
          // Only for something not found (404, or no manifest): no extra call when GitHub fails (rate limit…).
          const notFound = !err.status || err.status === 404;
          const gone = notFound && !ghFor(integ.launchedBy?.id).lowQuota() ? await repoGone(integ).catch(() => false) : false;
          out[integ.id] = { error: gone ? 'Dépôt introuvable sur GitHub (supprimé ?).' : err.message, gone, request, ...queueView(integ), finish: finishView(integ) };
        }
      }
    };
    await withSource('Mes intégrations', () => Promise.all(Array.from({ length: 4 }, worker)));
    return out;
  });

  // « Demander à Claude »: CLAUDE.md gets the rules, then an @claude message on the tracking issue.
  router.post('/api/launches/:id/features/request', ({ params }) => sendFeaturesRequest(realInteg(params.id)));

  async function sendFeaturesRequest(integ) {
    if (!integ.claude) throw new ApiError(409, 'Claude n’est pas activé sur ce dépôt (pas de claude.yml).');
    if (runner.active.has(integ.id)) throw new ApiError(409, 'Lancement en cours : attendez la fin.');
    if (publisher.active.has(integ.id)) throw new ApiError(409, 'Publication en cours : attendez la fin.');
    const gh = ghFor(integ.launchedBy?.id);
    const repo = `/repos/${integ.owner}/${integ.repoName}`;
    // A second message while Claude works would start a second run on the same subscription.
    const [lastRun] = await claudeRunsOf(gh, integ).catch(() => []);
    if (lastRun && lastRun.status !== 'completed') throw new ApiError(409, 'Claude travaille déjà sur ce dépôt : attendez la fin.');
    const { value } = await featuresOf(integ, { force: true });
    if (!value.missing.length) throw new ApiError(409, 'Rien ne manque : déclencheurs, actions de scène, widgets et traductions sont déjà là.');
    if (config.dryRun) return { simulated: true, missing: value.missing };
    const branch = integ.defaultBranch || 'main';
    let claudeMd;
    try {
      const { status, data } = await gh.request('GET', `${repo}/contents/CLAUDE.md?ref=${encodeURIComponent(branch)}`, { allow: [404] });
      const current = status === 404 ? '# CLAUDE.md\n' : Buffer.from(data.content ?? '', 'base64').toString('utf8');
      const next = claudeMdWithFeatures(current);
      if (next === null) {
        claudeMd = 'CLAUDE.md déjà à jour';
      } else {
        await gh.put(`${repo}/contents/CLAUDE.md`, {
          message: 'docs(claude): déclencheurs, actions de scène et widgets obligatoires',
          content: Buffer.from(next).toString('base64'),
          ...(status === 404 ? {} : { sha: data.sha }),
          branch,
        });
        claudeMd = 'CLAUDE.md mis à jour';
      }
    } catch (err) {
      claudeMd = `CLAUDE.md non mis à jour : ${err.message}`;
    }
    const posted = await postClaudeMessage(integ, featuresRequestText(value.missing));
    const request = { at: new Date().toISOString(), url: posted.url ?? null, missing: value.missing };
    await db.update((s) => {
      const target = s.integrations.find((i) => i.id === integ.id);
      if (target) {
        target.featuresRequest = request;
        delete target.featuresQueued;
        delete target.featuresQueueError;
      }
    });
    featuresCache.clear(`features:${integ.id}`);
    return { ...posted, claudeMd, request };
  }

  // « Demander à Claude » in batch: a queue, one repository at a time per Claude
  // subscription (several runs at once reach its limit). The next one is sent
  // when Claude has finished the previous one.
  const subscriptionOf = (integ) => (integ.claudeTokenSource === 'personal' ? `user:${integ.launchedBy?.id}` : 'shared');
  const patchInteg = (id, mutate) =>
    db.update((s) => {
      const target = s.integrations.find((i) => i.id === id);
      if (target) mutate(target);
    });

  router.post('/api/features/queue', async ({ body }) => {
    const ids = Array.isArray(body?.ids) ? body.ids.map(String).slice(0, 100) : [];
    if (!ids.length) throw new ApiError(400, 'Aucune intégration choisie.');
    const list = ids.map((id) => realInteg(id));
    const off = list.find((i) => !i.claude);
    if (off) throw new ApiError(409, `Claude n’est pas activé sur « ${off.displayName} » (pas de claude.yml).`);
    if (config.dryRun) return { simulated: true, queued: list.length };
    const at = new Date().toISOString();
    await groupUpdates(list.map((i) => i.id));
    await db.update((s) => {
      for (const integ of s.integrations.filter((i) => ids.includes(i.id))) {
        integ.featuresQueued = { at };
        delete integ.featuresQueueError;
      }
    });
    await featuresLoop.queue();
    const state = db.read().integrations.filter((i) => ids.includes(i.id));
    return { queued: state.filter((i) => i.featuresQueued).length, sent: state.filter((i) => !i.featuresQueued && !i.featuresQueueError).length };
  });

  /** Is Claude busy for this subscription: a request sent recently whose run is not over. */
  async function subscriptionBusy(integrations) {
    const last = integrations
      .filter((i) => i.featuresRequest?.at)
      .sort((a, b) => String(b.featuresRequest.at).localeCompare(String(a.featuresRequest.at)))[0];
    if (!last) return false;
    const age = Date.now() - new Date(last.featuresRequest.at).getTime();
    if (age < config.featuresQueueGapMs) return true; // the run may not be listed yet
    if (age > 6 * 3600_000) return false;
    const [run] = await claudeRunsOf(ghFor(last.launchedBy?.id), last).catch(() => []);
    return Boolean(run && run.status !== 'completed');
  }

  async function processFeaturesQueue() {
    const all = db.read().integrations.filter((i) => !i.simulate && i.repoCreated);
    const queued = all.filter((i) => i.featuresQueued).sort((a, b) => String(a.featuresQueued.at).localeCompare(String(b.featuresQueued.at)));
    const subs = [...new Set(queued.map(subscriptionOf))];
    for (const sub of subs) {
      if (await subscriptionBusy(all.filter((i) => subscriptionOf(i) === sub))) continue;
      const next = queued.find((i) => subscriptionOf(i) === sub);
      try {
        await sendFeaturesRequest(next);
      } catch (err) {
        // Claude busy on this repository, launch or publication running: tried again later.
        if (err.status === 409 && /travaille déjà|en cours/.test(err.message)) continue;
        await patchInteg(next.id, (target) => {
          delete target.featuresQueued;
          target.featuresQueueError = { at: new Date().toISOString(), message: err.message };
        });
        log.warn(`File « Demander à Claude » (${next.owner}/${next.repoName}) : ${err.message}`);
      }
    }
  }

  // --- « Importer des dépôts existants »: Gladys integrations not launched from this app ---
  const IMPORT_BATCH = 50;
  const importCache = new Cache(10 * 60_000);
  const knownRepos = () => new Set(db.read().integrations.filter((i) => !i.simulate).map((i) => `${i.owner}/${i.repoName}`.toLowerCase()));

  const needGithubToken = (who) => {
    if (!githubTokenFor(who.user.id)) throw new ApiError(400, 'Aucun jeton GitHub : collez le vôtre dans « Mon compte », ou un jeton commun dans « Réglages ».');
  };

  // scope=shared: other accounts' repositories on which the token's user can push.
  router.get('/api/import/candidates', async ({ query, auth: who }) => {
    needGithubToken(who);
    const owner = await resolveOwner(who.user.id, { strict: true });
    if (!owner) throw new ApiError(400, 'Réglez le compte ou l’organisation GitHub cible (Mon compte ou Réglages).');
    const shared = query.get('scope') === 'shared';
    const find = shared ? findShared : findCandidates;
    const scope = shared ? 'shared' : 'owner';
    // Kept 10 minutes: hundreds of manifests are read (each opening of the panel
    // asked them for every tab, to show the counts). « Actualiser » reads again.
    const { value, fetchedAt } = await importCache.get(
      `import:${who.user.id}:${scope}:${owner}`,
      () => withSource('liste des dépôts à importer', () => find(ghFor(who.user.id), owner, knownRepos())),
      { force: query.get('refresh') === '1' },
    );
    // Imported since: no longer offered.
    const known = knownRepos();
    // Removed from the list on purpose: still offered, but not checked.
    const removed = new Set(db.read().removedRepos ?? []);
    const candidates = value.candidates
      .filter((c) => !known.has(`${c.owner}/${c.repoName}`.toLowerCase()))
      .map((c) => (removed.has(`${c.owner}/${c.repoName}`.toLowerCase()) ? { ...c, removed: true } : c));
    return {
      owner,
      scope,
      // A fine-grained token only sees the repositories of its own resource owner: never those of other accounts.
      fineGrained: githubTokenFor(who.user.id).startsWith('github_pat_'),
      ...value,
      candidates,
      imported: value.candidates.length - candidates.length,
      maxRepos: MAX_PAGES * 100,
      fetchedAt: new Date(fetchedAt).toISOString(),
    };
  });

  // « Issues et PR »: open issues and pull requests of the integrations (GitHub search, kept 5 minutes).
  const threadsCache = new Cache(5 * 60_000);
  router.get('/api/threads', async ({ query, auth: who }) => {
    needGithubToken(who);
    const list = db.read().integrations.filter((i) => !i.simulate && i.repoCreated && i.owner && i.repoName);
    const { value, fetchedAt, stale, error } = await threadsCache.get(`threads:${who.user.id}`, () => openThreads(ghFor(who.user.id), list), {
      force: query.get('refresh') === '1',
    });
    return {
      ...value,
      owner: await resolveOwner(who.user.id),
      fetchedAt: new Date(fetchedAt).toISOString(),
      warning: stale ? `Liste de ${new Date(fetchedAt).toLocaleTimeString('fr-FR')} : ${error.message}` : null,
    };
  });

  // Invitations to collaborate waiting for the token's user (« Invitations » tab).
  router.get('/api/import/invitations', async ({ auth: who }) => {
    needGithubToken(who);
    try {
      return { invitations: await withSource('invitations', () => listInvitations(ghFor(who.user.id))) };
    } catch (err) {
      if (err.status === 403 || err.status === 404) {
        throw new ApiError(400, `GitHub refuse la lecture des invitations avec ce jeton (${err.message}). Utilisez un jeton classique (ghp_…) avec le scope repo : voir le README, « Accepter les invitations ».`);
      }
      throw err;
    }
  });

  router.post('/api/import/invitations/:id/accept', async ({ params, auth: who }) => {
    needGithubToken(who);
    if (!/^\d+$/.test(params.id)) throw new ApiError(400, 'Invitation invalide.');
    if (config.dryRun) throw new ApiError(409, 'Mode simulation (DRY_RUN) : rien n’est accepté.');
    // Security: only an invitation to a gladys-… repository (the list only has those).
    const invitation = (await listInvitations(ghFor(who.user.id))).find((i) => String(i.id) === params.id);
    if (!invitation) throw new ApiError(404, 'Invitation introuvable : seules les invitations à un dépôt gladys-… sont prises en compte.');
    try {
      await acceptInvitation(ghFor(who.user.id), params.id);
      importCache.clearPrefix(`import:${who.user.id}:`); // a new repository with my rights
    } catch (err) {
      // GitHub does not let a fine-grained token accept an invitation, whatever its permissions.
      if ((err.status === 403 || err.status === 404) && githubTokenFor(who.user.id).startsWith('github_pat_')) {
        throw new ApiError(400, 'GitHub ne permet pas d’accepter une invitation avec un jeton fine-grained (github_pat_…) : il faut un jeton classique (ghp_…) avec le scope repo. Voir le README, « Accepter les invitations ». Ou acceptez-la sur GitHub (lien « Voir »).');
      }
      throw err;
    }
    return { ok: true };
  });

  router.post('/api/import', async ({ body, auth: who }) => {
    const repos = Array.isArray(body?.repos) ? body.repos.map(String) : [];
    if (!repos.length) throw new ApiError(400, 'Aucun dépôt choisi.');
    // The page sends small batches: never drop repositories without saying so.
    if (repos.length > IMPORT_BATCH) throw new ApiError(400, `${IMPORT_BATCH} dépôts au plus par envoi.`);
    if (config.dryRun) throw new ApiError(409, 'Mode simulation (DRY_RUN) : rien n’est importé.');
    const gh = ghFor(who.user.id);
    const token = claudeTokenFor(who.user.id);
    return withSource('import', async () => {
      const results = [];
      // GitHub limit reached (or known to be): the rest is not tried, every call would fail.
      let stopped = gh.exhausted()?.message ?? null;
      // Manifest and claude.yml of every repository of the batch, read together
      // (1 GraphQL call instead of 2 REST calls per repository).
      const todo = stopped ? [] : repos.filter((full) => /^[^/]+\/[^/]+$/.test(full) && !knownRepos().has(full.toLowerCase()));
      const files = todo.flatMap((full) => {
        const [owner, repo] = full.split('/');
        return [FEATURES_MANIFEST, CLAUDE_WORKFLOW].map((path) => ({ owner, repo, path, ref: 'HEAD' }));
      });
      const texts = files.length ? await gh.readFiles(files).catch(() => []) : [];
      const knownFiles = new Map(todo.map((full, n) => [full, { manifest: texts[2 * n], claudeYml: texts[2 * n + 1] }]));
      for (const full of repos) {
        const [owner, repoName] = full.split('/');
        if (!owner || !repoName) {
          results.push({ repo: full, status: 'error', message: 'nom de dépôt invalide' });
          continue;
        }
        if (stopped) {
          results.push({ repo: full, status: 'error', notTried: true, message: `non tenté : ${stopped}` });
          continue;
        }
        if (knownRepos().has(full.toLowerCase())) {
          results.push({ repo: full, status: 'skipped', message: 'déjà dans « Mes intégrations »' });
          continue;
        }
        try {
          const fields = await importFields(gh, owner, repoName, { known: knownFiles.get(full) });
          const notes = [];
          // Claude's secret: only when asked (the repository may use someone else's subscription).
          if (fields.claude && body?.claudeSecret && token) {
            const path = `/repos/${owner}/${repoName}/actions/secrets`;
            const key = await gh.get(`${path}/public-key`);
            await gh.put(`${path}/CLAUDE_CODE_OAUTH_TOKEN`, { encrypted_value: await sealSecret(key.key, token), key_id: key.key_id });
            notes.push('secret Claude enregistré');
          }
          const message = 'Dépôt importé : pas lancé depuis l’appli.';
          const created = await runner.create({
            ...fields,
            simulate: false,
            imported: { at: new Date().toISOString(), by: who.user.username },
            repoCreated: true,
            actions: {},
            launchedBy: { id: who.user.id, username: who.user.username, virtual: Boolean(who.virtual) },
            claudeTokenSource: fields.claude ? claudeSource(who.user.id) : null,
            githubTokenSource: githubSource(who.user.id),
          });
          await patchInteg(created.id, (target) => {
            for (const step of STEPS) target.steps[step.id] = { status: 'done', message };
          });
          // Imported again on purpose: no longer « removed ».
          await db.update((state) => {
            if (state.removedRepos) state.removedRepos = state.removedRepos.filter((r) => r !== full.toLowerCase());
          });
          if (!fields.claude) notes.push('pas de claude.yml : « Demander à Claude » indisponible');
          if (fields.release) notes.push(`publiée en v${fields.release.version}`);
          results.push({ repo: full, status: 'imported', id: created.id, message: notes.join(', ') || 'importée' });
        } catch (err) {
          results.push({ repo: full, status: 'error', message: err.message });
          if (err.rateLimit || err.retryAfter) stopped = err.message;
        }
      }
      return { results, stopped };
    });
  });

  // « Terminer » (button, or automatic): Claude's work on a request for an integration
  // already published goes on to a pull request, a merge when its CI is green, then a new version.
  const finishView = (integ) => {
    const last = integ.featuresFinish?.last;
    return last ? { ...last, text: last.message ?? FINISH_TEXT[last.outcome] ?? last.outcome } : null;
  };

  const finishing = new Set(); // one « Terminer » at a time per integration (button, follow-up, autopilot)

  async function finishFeaturesOf(integ, { merge, follow }) {
    if (finishing.has(integ.id)) return finishView(integ) ?? { outcome: 'busy', text: 'Déjà en cours.' };
    finishing.add(integ.id);
    try {
      return await finishStep(integ, { merge, follow });
    } finally {
      finishing.delete(integ.id);
    }
  }

  async function finishStep(integ, { merge, follow }) {
    let result;
    try {
      result = await finishFeatures(ghFor(integ.launchedBy?.id), integ, {
        merge,
        publishing: publisher.active.has(integ.id),
        actions: {
          openPr: (target, branch) =>
            openClaudePr(target, { branch }, `${target.displayName} : déclencheurs, actions de scène, widgets et langues`),
          askClaude: (target, text) => postClaudeMessage(target, text),
          startPublication,
        },
      });
    } catch (err) {
      result = { outcome: 'error', message: err.message, memo: integ.featuresFinish ?? {} };
    }
    const text = result.message ?? FINISH_TEXT[result.outcome] ?? result.outcome;
    const last = { at: new Date().toISOString(), outcome: result.outcome, text, ...(result.message ? { message: result.message } : {}) };
    await db.update((s) => {
      const target = s.integrations.find((i) => i.id === integ.id);
      if (!target) return;
      // « Terminer » clicked: followed every 10 minutes until the new version is out.
      const followed = follow ?? Boolean(integ.featuresFinish?.follow);
      target.featuresFinish = { ...result.memo, last, ...(followed && featuresPending(target) ? { follow: true } : {}) };
    });
    featuresCache.clear(`features:${integ.id}`);
    await alertOutcome(integ, result.outcome === 'ci-failed' ? '' : result.outcome); // ci-failed here: already said to Claude, not given up
    return last;
  }

  // Every minute: the queue of requests, and the integrations followed after « Terminer ».
  // 10 minutes: each pass costs 4 to 7 GitHub calls per integration (2 minutes
  // with dozens of integrations followed went over the 5 000 calls an hour).
  const FOLLOW_EVERY_MS = 10 * 60_000;
  const featuresLoop = {
    running: null,
    queueing: null,
    queue() {
      this.queueing ??= withSource('file « Demander à Claude »', processFeaturesQueue)
        .catch((err) => log.warn(`File « Demander à Claude » : ${err.message}`))
        .finally(() => {
          this.queueing = null;
        });
      return this.queueing;
    },
    async follow() {
      for (const integ of db.read().integrations) {
        if (!integ.featuresFinish?.follow || integ.simulate) continue;
        if (!featuresPending(integ)) {
          await patchInteg(integ.id, (t) => {
            if (t.featuresFinish) delete t.featuresFinish.follow;
          });
          continue;
        }
        const lastAt = integ.featuresFinish.last?.at ? new Date(integ.featuresFinish.last.at).getTime() : 0;
        if (Date.now() - lastAt < FOLLOW_EVERY_MS || publisher.active.has(integ.id) || runner.active.has(integ.id)) continue;
        // Few GitHub calls left: wait for the reset (what a person clicks goes first).
        if (ghFor(integ.launchedBy?.id).lowQuota()) continue;
        await finishFeaturesOf(integ, { merge: true });
      }
    },
    tick() {
      if (config.dryRun) return Promise.resolve();
      this.running ??= Promise.all([
        alertQuotas().catch(() => {}),
        this.queue(),
        withSource('suivi « Terminer »', () => this.follow().then(() => announceUpdateBatches()))
          .catch((err) => log.warn(`Suivi « Terminer » : ${err.message}`)),
      ]).finally(() => {
        this.running = null;
      });
      return this.running;
    },
    start() {
      if (this.timer) return;
      this.timer = setInterval(() => this.tick(), 60_000);
      this.timer.unref?.();
    },
    stop() {
      clearInterval(this.timer);
      this.timer = null;
    },
  };

  // « Terminer » in batch: the updates are grouped (one forum message once they are all out).
  router.post('/api/features/finish', async ({ body }) => {
    const ids = Array.isArray(body?.ids) ? body.ids.map(String).slice(0, 100) : [];
    if (!ids.length) throw new ApiError(400, 'Aucune intégration choisie.');
    const list = ids.map((id) => realInteg(id, { needIssue: false }));
    if (config.dryRun) return { simulated: true };
    await groupUpdates(list.map((i) => i.id));
    const results = [];
    for (const id of ids) {
      const integ = db.read().integrations.find((i) => i.id === id);
      if (runner.active.has(id)) {
        results.push({ id, displayName: integ.displayName, outcome: 'error', text: 'Lancement en cours : attendez la fin.' });
        continue;
      }
      const done = await finishFeaturesOf(integ, { merge: true, follow: true });
      results.push({ id, displayName: integ.displayName, ...done });
    }
    return { results };
  });

  router.post('/api/launches/:id/features/finish', async ({ params }) => {
    const integ = realInteg(params.id, { needIssue: false });
    if (runner.active.has(integ.id)) throw new ApiError(409, 'Lancement en cours : attendez la fin.');
    if (config.dryRun) return { simulated: true };
    const done = await finishFeaturesOf(integ, { merge: true, follow: true });
    if (done.outcome === 'error') throw new ApiError(502, done.message);
    return { ...done, follow: Boolean(db.read().integrations.find((i) => i.id === integ.id)?.featuresFinish?.follow) };
  });

  // --- automatic end of development (Réglages → « Fin du développement ») ---
  const autopilot = new AutoPilot({
    db,
    // Conditional GETs: a pass over unchanged repositories costs (almost) nothing.
    ghFor: (integ) => ghFor(integ.launchedBy?.id),
    mode: () => (config.dryRun ? 'off' : (db.state.settings?.autoPublish ?? DEFAULT_SETTINGS.autoPublish)),
    eligible: (integ) =>
      !integ.release &&
      Boolean(integ.issueNumber) &&
      !runner.active.has(integ.id) &&
      !publisher.active.has(integ.id) &&
      ['done', 'warning'].includes(runner.summary(integ).status),
    actions: {
      openPr: openClaudePr,
      askClaude: (integ, text) => postClaudeMessage(integ, text),
      startPublication,
      // Same pace as the follow-up after « Terminer » (4 to 7 calls each time): not every 5 minutes.
      finishFeatures: (integ) => {
        const lastAt = integ.featuresFinish?.last?.at ? new Date(integ.featuresFinish.last.at).getTime() : 0;
        if (Date.now() - lastAt < FOLLOW_EVERY_MS) return null;
        return finishFeaturesOf(integ, { merge: autopilot.mode() === 'merge' });
      },
    },
    // « ci-failed » is also said while Claude fixes it: an alert only once the app has given up.
    onOutcome: (integ, outcome) => {
      const asks = db.state.integrations.find((i) => i.id === integ.id)?.autopilot?.fixAsks ?? 0;
      return alertOutcome(integ, outcome === 'ci-failed' && asks < MAX_FIX_REQUESTS ? '' : outcome);
    },
    featuresEligible: (integ) =>
      Boolean(integ.release) && featuresPending(integ) && !runner.active.has(integ.id) && !publisher.active.has(integ.id),
  });

  // « Oublier » / « Retirer de la liste »: nothing is done on GitHub. A repository
  // still there is remembered as removed: the import no longer checks it (a
  // duplicate does not come back by mistake), an explicit import takes it back.
  router.delete('/api/launches/:id', async ({ params, auth: who }) => {
    const integ = runner.find(params.id);
    if (runner.active.has(integ.id)) throw new ApiError(409, 'Lancement en cours : attendez la fin.');
    if (publisher.active.has(integ.id)) throw new ApiError(409, 'Publication en cours : attendez la fin.');
    const real = !integ.simulate && integ.repoCreated;
    // GitHub out of reach (limit…): taken as still there, remembered as removed (harmless).
    const kept = real && !(await repoGone(integ).catch(() => false));
    const full = `${integ.owner}/${integ.repoName}`;
    await db.update((state) => {
      state.integrations = state.integrations.filter((i) => i.id !== integ.id);
      state.reservations = state.reservations.filter((r) => r.integrationId !== integ.id);
      if (kept) state.removedRepos = [...new Set([...(state.removedRepos ?? []), full.toLowerCase()])];
    });
    featuresCache.clear(`features:${integ.id}`);
    threadsCache.clear();
    importCache.clear();
    if (real && !who.virtual) {
      await auth.audit(kept ? `Intégration retirée de la liste (dépôt ${full} gardé sur GitHub)` : `Intégration oubliée (dépôt ${full} supprimé)`, {
        actor: who.user.username,
      });
    }
    return { ok: true, kept };
  });

  registerAuthRoutes(router, {
    auth,
    config,
    hasSharedClaudeToken: () => Boolean(db.state.secrets?.claudeToken),
    hasSharedGithubToken: () => Boolean(githubToken()),
    onGithubChange: forgetGithub,
  });

  // --- "Générer mon jeton": `claude setup-token` run on the server ---------------
  const claudeSetup = new ClaudeTokenGenerator({
    dataDir: config.dataDir,
    steps: claudeSteps,
    onToken: async (job, token) => {
      registerSecret(token);
      if (job.target === 'shared') {
        await db.update((s) => {
          s.secrets.claudeToken = token;
        });
      } else {
        await auth.updateUser(job.ownerId, (u) => {
          u.claudeToken = token;
        });
      }
      // Awaited: the generation is « done » only once the journal says so.
      await auth.audit(job.target === 'shared' ? 'Jeton Claude commun généré' : 'Jeton Claude personnel généré', {
        actor: job.username,
      });
    },
  });

  /** personal: my own token (accounts on); shared: the common one (administrators). */
  function setupTarget(who, target) {
    const t = target === 'shared' ? 'shared' : 'personal';
    if (t === 'shared' && who.user.role !== 'admin') throw new ApiError(403, 'Réservé aux administrateurs.');
    if (t === 'personal' && who.virtual) {
      throw new ApiError(409, 'Comptes désactivés (NO_PASSWORD=true) : générez le jeton commun depuis Réglages.');
    }
    return t;
  }

  const setupCall = (fn) => {
    try {
      return fn();
    } catch (err) {
      throw new ApiError(err.status ?? 500, err.message);
    }
  };

  // Generation and test both download Claude Code: one at a time (memory).
  const notTesting = () => {
    if (claudeCheck.active()) throw new ApiError(409, 'Un test de jeton est en cours : réessayez dans une minute.');
  };

  router.get('/api/claude-token/generate', ({ auth: who }) => claudeSetup.status(who.user.id));
  router.post('/api/claude-token/generate', ({ auth: who, body }) => {
    const target = setupTarget(who, body?.target);
    notTesting();
    return setupCall(() => claudeSetup.start({ ownerId: who.user.id, username: who.user.username, target }));
  });
  router.post('/api/claude-token/generate/code', ({ auth: who, body }) =>
    setupCall(() => claudeSetup.submitCode(who.user.id, body?.code)),
  );
  router.post('/api/claude-token/generate/cancel', ({ auth: who }) => claudeSetup.cancel(who.user.id));

  // --- "Tester le jeton Claude": `claude -p` run on the server with the saved token ---
  const claudeCheck = new ClaudeTokenTester({ dataDir: config.dataDir, steps: claudeSteps });

  router.get('/api/claude-token/test', ({ auth: who }) => claudeCheck.status(who.user.id));
  router.post('/api/claude-token/test', async ({ auth: who, body }) => {
    const target = setupTarget(who, body?.target);
    const token = target === 'shared' ? db.state.secrets?.claudeToken : auth.findUser(who.user.id)?.claudeToken;
    if (!token) {
      throw new ApiError(400, target === 'shared' ? 'Aucun jeton Claude commun à tester.' : 'Aucun jeton Claude personnel à tester.');
    }
    if (claudeSetup.active()) throw new ApiError(409, 'Une génération de jeton est en cours : réessayez dans quelques minutes.');
    await auth.audit(target === 'shared' ? 'Jeton Claude commun testé' : 'Jeton Claude personnel testé', { actor: who.user.username });
    const model = db.state.settings?.claudeModel || '';
    return setupCall(() => claudeCheck.start({ ownerId: who.user.id, username: who.user.username, target, token, model }));
  });
  router.post('/api/claude-token/test/cancel', ({ auth: who }) => claudeCheck.cancel(who.user.id));

  // --- HTTP -----------------------------------------------------------------------

  async function handle(req, res) {
    const url = new URL(req.url, 'http://local');
    let path = url.pathname;
    const client = clientInfo(req, config.trustProxy);

    // Health check: always answered, without auth or base path (Docker).
    // 503 when the state cannot be saved any more (disk full, rights): the container is shown unhealthy.
    if (path === '/healthz') return db.lastError ? send(req, res, 503, { ok: false, error: 'state.json non enregistré' }) : send(req, res, 200, { ok: true });
    // Numbers for a monitoring tool (Prometheus format): only with METRICS_TOKEN set, and given by the caller.
    if (path === '/metrics') {
      const given = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer /i, ''));
      const wanted = Buffer.from(config.metricsToken);
      if (!config.metricsToken || given.length !== wanted.length || !timingSafeEqual(given, wanted)) return send(req, res, 404, { error: 'Introuvable' });
      return send(req, res, 200, metrics(), { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    }

    // DNS rebinding guard: a page of another site that resolves to this
    // server must not be able to call the API as same-origin.
    if (!isHostAllowed(req.headers.host, config.allowedHosts)) {
      log.warn('Nom d’hôte refusé', { host: String(req.headers.host ?? '').slice(0, 100), ip: client.ip });
      return send(req, res, 421, {
        error: `Nom d’hôte « ${hostName(req.headers.host)} » non autorisé : ajoutez-le à ALLOWED_HOSTS dans .env.`,
      });
    }

    if (config.basePath) {
      if (path === config.basePath) {
        res.writeHead(301, { location: `${config.basePath}/${url.search}` });
        return res.end();
      }
      if (!path.startsWith(`${config.basePath}/`)) return send(req, res, 404, { error: 'Introuvable' });
      path = path.slice(config.basePath.length);
    }

    if (path.startsWith('/api/')) {
      // Requests that change something must come from the app itself
      // (custom header = no cross-site form, no simple CORS request).
      if (!['GET', 'HEAD'].includes(req.method)) {
        const site = req.headers['sec-fetch-site'];
        if (req.headers['x-requested-with'] !== 'integration-studio' || site === 'cross-site') {
          return send(req, res, 403, { error: 'Requête refusée.' });
        }
      }
      const found = router.match(req.method === 'HEAD' ? 'GET' : req.method, path);
      if (!found) return send(req, res, 404, { error: 'Introuvable' });
      if (found.methodNotAllowed) return send(req, res, 405, { error: 'Méthode non autorisée' });

      // Accounts: who is calling, and may they do this?
      const who = auth.authenticate(req);
      if (!found.options.public) {
        if (!who) return send(req, res, 401, { error: 'Connexion requise.', details: { login: true } });
        if (who.access !== 'full' && !found.options.restricted) {
          const why =
            who.access === 'password'
              ? 'Changez d’abord votre mot de passe (page Mon compte).'
              : 'Activez d’abord la double authentification (page Mon compte).';
          return send(req, res, 403, { error: why, details: { access: who.access } });
        }
        const needed = found.options.role ?? (['GET', 'HEAD'].includes(req.method) ? 'viewer' : 'member');
        if (roleRank(who.user.role) < roleRank(needed)) {
          return send(req, res, 403, { error: 'Votre rôle ne permet pas cette action.' });
        }
      }
      try {
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJsonBody(req) : undefined;
        const result = await found.handler({
          req,
          res,
          params: found.params,
          query: url.searchParams,
          body,
          client,
          auth: who,
        });
        if (result !== undefined && !res.headersSent) send(req, res, 200, result);
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 502;
        if (!(err instanceof ApiError)) log.error(`${req.method} ${path} a échoué`, { error: err.message });
        if (!res.headersSent) send(req, res, status, { error: err.message, details: err.details });
        else res.end();
      }
      return undefined;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (await serveStatic(req, res, PUBLIC_DIR, path, config.basePath)) return undefined;
    }
    return send(req, res, 404, { error: 'Introuvable' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      log.error('Erreur inattendue', { error: err.message });
      if (!res.headersSent) send(req, res, 500, { error: 'Erreur interne' });
    });
  });
  // SSE connections stay open: keep Node's default timeouts out of their way.
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  server.on('close', () => {
    monitor.stopAll();
    threads.stop();
    autopilot.stop();
    hub.closeAll();
    claudeSetup.close();
    claudeCheck.close();
  });

  // Passes of the background loops, counted for /metrics.
  health.wrap('fin automatique', autopilot, 'checkAll');
  health.wrap('suivi des issues et PR', threads, 'checkAll');
  health.wrap('file et suivi « Terminer »', featuresLoop, 'tick');

  return { server, router, cache, sources, dashboard, runner, publisher, hub, github, githubCache, monitor, auth, claudeSetup, claudeCheck, resumeBatches, threads, autopilot, featuresLoop, health, alerts, backups, runBackup };
}
