// -----------------------------------------------------------------------------
// Watch mode « Issues et pull requests » (closest thing to GitHub's "Custom"
// watch, which the API cannot set): the repository is not watched (only
// participation and @mentions), and the account of the GitHub token is
// subscribed to each issue and pull request of the repository, as they come
// (tracking issue, Claude's pull request, Dependabot security updates,
// contributions…). Checked every 30 minutes: a repository is read once, then
// GitHub's search says which repositories got a new issue or pull request
// (2 queries per owner, on the search's own quota) and only those are read.
// The date of the last check is kept with each integration (watchCheckedAt):
// a restart does not read every repository again.
// -----------------------------------------------------------------------------

import { withSource } from '../github.js';
import { msg } from '../i18n.js';
import { log } from '../log.js';
import { createdSince } from './inbox.js';

export const THREADS_POLL_MS = 30 * 60_000;
// GitHub search: 30 calls a minute.
const SEARCH_DELAY_MS = 2_100;
// The search looks further back than the last pass (its index can be late).
const SEARCH_MARGIN_MS = 60 * 60_000;
// Last check older than this (app stopped for long): the repository is read, not searched.
const SEARCH_MAX_AGE_MS = 7 * 24 * 3600_000;

const SUBSCRIBE = `mutation($id: ID!) {
  updateSubscription(input: { subscribableId: $id, state: SUBSCRIBED }) { subscribable { viewerSubscription } }
}`;

export class ThreadWatcher {
  /**
   * @param {object} o
   * @param {import('../db.js').Db} o.db
   * @param {(integ) => import('../github.js').GitHub} o.ghFor - client with the launcher's token
   */
  constructor({ db, ghFor, gh, intervalMs = THREADS_POLL_MS, searchDelayMs = SEARCH_DELAY_MS }) {
    this.searchDelayMs = searchDelayMs;
    this.db = db;
    this.ghFor = ghFor ?? (() => gh);
    this.intervalMs = intervalMs;
    this.timer = null;
    this.running = null;
  }

  start(firstDelayMs = 60_000) {
    if (this.timer) return;
    const first = setTimeout(() => this.checkAll(), firstDelayMs);
    first.unref?.();
    this.timer = setInterval(() => this.checkAll(), this.intervalMs);
    this.timer.unref?.();
    this.first = first;
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.first);
    this.timer = null;
  }

  /** Integrations in this mode: real repositories created by a launch. */
  targets() {
    return this.db
      .read()
      .integrations.filter((i) => !i.simulate && i.repoCreated && i.watchMode === 'custom' && !i.watchStopped);
  }

  /** One pass over every repository (one pass at a time). */
  checkAll() {
    if (this.running) return this.running;
    this.running = withSource(msg('suivi des issues et PR'), async () => {
      const started = Date.now();
      // Few GitHub calls left: wait for the reset (what a person clicks goes first).
      const list = this.targets().filter((integ) => this.ghFor(integ).token && !this.ghFor(integ).lowQuota?.());
      const created = await this.createdSearch(list, started);
      const ok = [];
      for (const integ of list) {
        const found = created.get(this.ghFor(integ));
        // Nothing created there since its last check (said by the search): no call.
        // Always read: a repository never checked (or long ago), or when the search failed.
        const searched = found && this.searchable(integ, started);
        if (!searched || found.has(`${integ.owner}/${integ.repoName}`.toLowerCase())) {
          try {
            await this.check(integ);
          } catch (err) {
            log.warn(msg('Suivi des issues et PR de {repo} : {error}', { repo: `${integ.owner}/${integ.repoName}`, error: err.message }));
            if (err.status === 404) await this.save(integ.id, { watchStopped: msg('Dépôt introuvable') });
            continue; // its date is not moved: looked at again from the same point
          }
        }
        ok.push(integ.id);
      }
      // One write for the whole pass.
      const at = new Date(started).toISOString();
      if (ok.length) {
        await this.db.update((state) => {
          for (const integ of state.integrations) if (ok.includes(integ.id)) integ.watchCheckedAt = at;
        });
      }
    }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * Repositories with an issue or a pull request created since the last pass, per
   * client: Map client -> Set of "owner/repo" (lower case), or null when not known
   * (search failed): every repository is read. Clients without any repository checked yet have no entry.
   */
  async createdSearch(list, now = Date.now()) {
    const owners = new Map(); // client -> { owners, oldest check (ms) }
    for (const integ of list.filter((i) => this.searchable(i, now))) {
      const gh = this.ghFor(integ);
      if (!owners.has(gh)) owners.set(gh, { set: new Set(), oldest: Infinity });
      const entry = owners.get(gh);
      entry.set.add(String(integ.owner).toLowerCase());
      entry.oldest = Math.min(entry.oldest, new Date(integ.watchCheckedAt).getTime());
    }
    const found = new Map();
    let searches = 0;
    for (const [gh, { set, oldest }] of owners) {
      const since = new Date(oldest - SEARCH_MARGIN_MS).toISOString();
      try {
        const repos = new Set();
        for (const owner of set) {
          if (searches++ && this.searchDelayMs) await new Promise((r) => setTimeout(r, this.searchDelayMs));
          for (const full of await createdSince(gh, owner, since)) repos.add(full);
        }
        found.set(gh, repos);
      } catch (err) {
        log.warn(msg('Recherche des nouvelles issues et pull requests : {error} (lecture dépôt par dépôt)', { error: err.message }));
        found.set(gh, null);
      }
    }
    return found;
  }

  /** Checked not long ago: the search can say whether something was created since. */
  searchable(integ, now = Date.now()) {
    const at = integ.watchCheckedAt ? new Date(integ.watchCheckedAt).getTime() : NaN;
    return Number.isFinite(at) && now - at < SEARCH_MAX_AGE_MS && at <= now;
  }

  /** Subscribes to the issues and pull requests created since the last pass. */
  async check(integ) {
    const done = integ.watchedUpTo ?? 0;
    const gh = this.ghFor(integ);
    const items = await gh.get(
      `/repos/${integ.owner}/${integ.repoName}/issues?state=all&sort=created&direction=desc&per_page=50`,
    );
    const fresh = (Array.isArray(items) ? items : [])
      .filter((i) => i.number > done && i.node_id)
      .sort((a, b) => a.number - b.number);
    let upTo = done;
    try {
      for (const item of fresh) {
        await gh.graphql(SUBSCRIBE, { id: item.node_id }); // stops here on error: retried next pass
        upTo = item.number;
        log.info(
          item.pull_request
            ? msg('Abonné à la pull request #{number} de {repo}', { number: item.number, repo: `${integ.owner}/${integ.repoName}` })
            : msg('Abonné à l’issue #{number} de {repo}', { number: item.number, repo: `${integ.owner}/${integ.repoName}` }),
        );
      }
    } finally {
      // What was subscribed before an error is kept.
      if (upTo !== done) await this.save(integ.id, { watchedUpTo: upTo });
    }
    return fresh.length;
  }

  save(id, fields) {
    return this.db.update((state) => {
      const integ = state.integrations.find((i) => i.id === id);
      if (integ) Object.assign(integ, fields);
    });
  }
}
