// -----------------------------------------------------------------------------
// Watch mode « Issues et pull requests » (closest thing to GitHub's "Custom"
// watch, which the API cannot set): the repository is not watched (only
// participation and @mentions), and the account of the GitHub token is
// subscribed to each issue and pull request of the repository, as they come
// (tracking issue, Claude's pull request, Dependabot security updates,
// contributions…). Checked every 30 minutes: the first pass reads every
// repository; the next ones ask GitHub's search which repositories got a new
// issue or pull request (2 queries per owner, on the search's own quota) and
// read only those.
// -----------------------------------------------------------------------------

import { withSource } from '../github.js';
import { log } from '../log.js';
import { createdSince } from './inbox.js';

export const THREADS_POLL_MS = 30 * 60_000;
// GitHub search: 30 calls a minute.
const SEARCH_DELAY_MS = 2_100;
// The search looks further back than the last pass (its index can be late).
const SEARCH_MARGIN_MS = 60 * 60_000;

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
    this.checked = new Map(); // client -> start (ms) of its last pass without error
    this.known = new Set(); // ids read or cleared by the search at the last pass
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
    this.running = withSource('suivi des issues et PR', async () => {
      const started = Date.now();
      // Few GitHub calls left: wait for the reset (what a person clicks goes first).
      const list = this.targets().filter((integ) => this.ghFor(integ).token && !this.ghFor(integ).lowQuota?.());
      const created = await this.createdSearch(list);
      const failed = new Set();
      const known = new Set();
      for (const integ of list) {
        const gh = this.ghFor(integ);
        const found = created.get(gh);
        known.add(integ.id);
        // Nothing created there since the last pass (said by the search): no call.
        // Always read: a repository not in the last pass, or when the search failed.
        if (found && this.known.has(integ.id) && !found.has(`${integ.owner}/${integ.repoName}`.toLowerCase())) continue;
        try {
          await this.check(integ);
        } catch (err) {
          log.warn(`Suivi des issues et PR de ${integ.owner}/${integ.repoName} : ${err.message}`);
          if (err.status === 404) await this.save(integ.id, { watchStopped: 'Dépôt introuvable' });
          else {
            failed.add(gh);
            known.delete(integ.id); // read again at the next pass, whatever the search says
          }
        }
      }
      this.known = known;
      for (const gh of created.keys()) if (!failed.has(gh)) this.checked.set(gh, started);
    }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * Repositories with an issue or a pull request created since the last pass, per
   * client: Map client -> Set of "owner/repo" (lower case), or null when not known
   * (first pass, search failed): every repository is read.
   */
  async createdSearch(list) {
    const owners = new Map(); // client -> owners
    for (const integ of list) {
      const gh = this.ghFor(integ);
      if (!owners.has(gh)) owners.set(gh, new Set());
      owners.get(gh).add(String(integ.owner).toLowerCase());
    }
    const found = new Map();
    let searches = 0;
    for (const [gh, set] of owners) {
      const last = this.checked.get(gh);
      if (!last) {
        found.set(gh, null);
        continue;
      }
      const since = new Date(last - SEARCH_MARGIN_MS).toISOString();
      try {
        const repos = new Set();
        for (const owner of set) {
          if (searches++ && this.searchDelayMs) await new Promise((r) => setTimeout(r, this.searchDelayMs));
          for (const full of await createdSince(gh, owner, since)) repos.add(full);
        }
        found.set(gh, repos);
      } catch (err) {
        log.warn(`Recherche des nouvelles issues et pull requests : ${err.message} (lecture dépôt par dépôt)`);
        found.set(gh, null);
      }
    }
    return found;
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
        log.info(`Abonné à ${item.pull_request ? 'la pull request' : 'l’issue'} #${item.number} de ${integ.owner}/${integ.repoName}`);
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
