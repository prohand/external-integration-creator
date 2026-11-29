// -----------------------------------------------------------------------------
// Watch mode « Issues et pull requests » (closest thing to GitHub's "Custom"
// watch, which the API cannot set): the repository is not watched (only
// participation and @mentions), and the account of the GitHub token is
// subscribed to each issue and pull request of the repository, as they come
// (tracking issue, Claude's pull request, Dependabot security updates,
// contributions…). Checked every 30 minutes, one request per repository.
// -----------------------------------------------------------------------------

import { withSource } from '../github.js';
import { log } from '../log.js';

export const THREADS_POLL_MS = 30 * 60_000;

const SUBSCRIBE = `mutation($id: ID!) {
  updateSubscription(input: { subscribableId: $id, state: SUBSCRIBED }) { subscribable { viewerSubscription } }
}`;

export class ThreadWatcher {
  /**
   * @param {object} o
   * @param {import('../db.js').Db} o.db
   * @param {(integ) => import('../github.js').GitHub} o.ghFor - client with the launcher's token
   */
  constructor({ db, ghFor, gh, intervalMs = THREADS_POLL_MS }) {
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
      for (const integ of this.targets()) {
        const gh = this.ghFor(integ);
        // Few GitHub calls left: wait for the reset (what a person clicks goes first).
        if (!gh.token || gh.lowQuota?.()) continue;
        try {
          await this.check(integ);
        } catch (err) {
          log.warn(`Suivi des issues et PR de ${integ.owner}/${integ.repoName} : ${err.message}`);
          if (err.status === 404) await this.save(integ.id, { watchStopped: 'Dépôt introuvable' });
        }
      }
    }).finally(() => {
      this.running = null;
    });
    return this.running;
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
