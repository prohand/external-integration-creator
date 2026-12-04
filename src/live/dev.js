// -----------------------------------------------------------------------------
// Live development follow-up: what Claude (or anyone) is doing in the new
// repository, read from the GitHub API. No webhook: the app polls GitHub,
// only while a "Développement" page is open (see DevMonitor).
// -----------------------------------------------------------------------------

import { msg } from '../i18n.js';

const CI_WORKFLOW = '.github/workflows/ci.yml';
// A 404 (no claude.yml, branch deleted) is not asked again for 10 minutes.
export const MISS_MS = 10 * 60_000;
// Steps (jobs) of a run in progress: read again once a minute at most. They
// change all the time, so each read is counted in the quota (never a 304).
export const LIVE_JOBS_MS = 55_000;

/** Pull requests of a repository, newest first: the same address for every reader (one answer kept, one 304). */
// Pages of comments of the tracking issue read at most (100 each).
const COMMENT_PAGES = 10;
export const pullsPath = (integ) => `/repos/${integ.owner}/${integ.repoName}/pulls?state=all&per_page=50`;
const MAX_ACTIVITY = 60;
const STOPPED = { failure: msg('échec'), cancelled: msg('annulé'), timed_out: msg('délai dépassé') };

// --- parsing helpers (pure, tested) ---------------------------------------------------

/**
 * Claude's tracking comment (claude-code-action): state, todo list, branch.
 * Returns null when the comment is not Claude's tracking comment.
 */
export function parseTrackingComment(body) {
  const text = String(body ?? '');
  const heading = /\*\*Claude (finished|encountered an error|is working|Code is working)[^*]*\*\*/i.exec(text);
  if (!heading) return null;
  const word = heading[1].toLowerCase();
  const state = word === 'finished' ? 'finished' : word.startsWith('encountered') ? 'error' : 'working';
  const items = [...text.matchAll(/^\s*[-*]\s+\[( |x|X)\]\s+(.+?)\s*$/gm)].map((m) => ({
    done: m[1].toLowerCase() === 'x',
    text: m[2].replace(/<[^>]+>/g, '').trim(),
  }));
  const branch = /\/tree\/([^\s)]+)\)/.exec(text)?.[1];
  const createPr = /\[Create PR[^\]]*\]\((https:\/\/[^)\s]+)\)/i.exec(text)?.[1] ?? null;
  return {
    state,
    title: heading[0].replace(/\*/g, ''),
    items,
    done: items.filter((i) => i.done).length,
    total: items.length,
    branch: branch ? decodeURIComponent(branch) : null,
    createPrUrl: createPr,
  };
}

/** "Claude AI usage limit reached|1749924000" and friends, in a job log. */
export function detectUsageLimit(log) {
  const text = String(log ?? '');
  const withReset = /usage limit reached\|(\d{10})/i.exec(text);
  if (withReset) return { resetAt: new Date(Number(withReset[1]) * 1000).toISOString() };
  if (/(usage|rate) limit (reached|exceeded)|limit will reset|out of (usage|extra usage)|5-hour limit|weekly limit/i.test(text)) {
    return { resetAt: null };
  }
  return null;
}

/** "Reached maximum number of turns (40)": Claude stopped before the end (--max-turns). */
export function detectMaxTurns(log) {
  const match = /Reached maximum number of turns \((\d+)\)/i.exec(String(log ?? ''));
  return match ? { turns: Number(match[1]) } : null;
}

const durationMs = (start, end) => (start ? Math.max(0, new Date(end ?? Date.now()) - new Date(start)) : null);

function runView(run, jobs = []) {
  if (!run) return null;
  return {
    id: run.id,
    status: run.status,
    conclusion: run.conclusion ?? null,
    startedAt: run.run_started_at ?? run.created_at,
    updatedAt: run.updated_at,
    durationMs: durationMs(run.run_started_at ?? run.created_at, run.status === 'completed' ? run.updated_at : null),
    url: run.html_url,
    event: run.event,
    steps: jobs.flatMap((job) =>
      (job.steps ?? []).map((st) => ({ job: job.name, name: st.name, status: st.status, conclusion: st.conclusion ?? null })),
    ),
  };
}

// --- snapshot ---------------------------------------------------------------------------

/**
 * Reads the development state of `integ` on GitHub.
 * @param {import('../github.js').GitHub} gh
 * @param {object} memo - per-integration memory (logs already read, CI dispatched…)
 * @param {object} [known] - { claudeRuns }: what the caller has just read (not asked twice)
 */
export async function devSnapshot(gh, integ, memo = {}, known = {}) {
  const repo = `/repos/${integ.owner}/${integ.repoName}`;
  const base = integ.defaultBranch || 'main';
  const snap = {
    updatedAt: new Date().toISOString(),
    claudeEnabled: Boolean(integ.claude),
    issue: integ.issueNumber ? { number: integ.issueNumber, url: integ.links?.issue ?? null } : null,
    plan: null,
    claudeRun: null,
    branch: null,
    commits: [],
    files: [],
    totals: { additions: 0, deletions: 0 },
    pr: null,
    ci: null,
    alerts: [],
    activity: [],
  };
  const activity = [];

  // 1. Issue comments: Claude's plan, messages.
  let comments = [];
  if (integ.issueNumber) {
    // Oldest first: past 100 comments, Claude's newest ones are on the next pages (the
    // pages already read answer 304 when unchanged: free in the GitHub quota).
    comments = [];
    for (let page = 1; page <= COMMENT_PAGES; page += 1) {
      const list = await gh.get(`${repo}/issues/${integ.issueNumber}/comments?per_page=100&page=${page}`);
      if (!Array.isArray(list)) break;
      comments.push(...list);
      if (list.length < 100) break;
    }
    const tracking = [...comments].reverse().find((c) => c.user?.type === 'Bot' && parseTrackingComment(c.body));
    if (tracking) snap.plan = { ...parseTrackingComment(tracking.body), url: tracking.html_url, updatedAt: tracking.updated_at };
    for (const c of comments) {
      if (c === tracking) continue;
      const bot = c.user?.type === 'Bot';
      activity.push({
        t: c.created_at,
        kind: bot ? 'claude' : 'message',
        text: bot
          ? msg('Réponse de Claude : {text}', { text: excerpt(c.body) })
          : msg('Message de {author} : {text}', { author: c.user?.login ?? '?', text: excerpt(c.body) }),
        url: c.html_url,
      });
    }
  }

  // 2. Claude's last run (workflow claude.yml).
  const claudeRuns = known.claudeRuns ?? (await claudeRunsOf(gh, integ));
  const lastRun = claudeRuns[0];
  if (lastRun) {
    const jobs = await jobsOf(gh, repo, lastRun, memo);
    snap.claudeRun = runView(lastRun, jobs);
    if (lastRun.conclusion === 'failure') {
      const { limit, maxTurns } = await failureOf(gh, repo, jobs, memo);
      snap.claudeRun.stop = limit ? { reason: 'limit', resetAt: limit.resetAt } : maxTurns ? { reason: 'max-turns', turns: maxTurns.turns } : { reason: 'error' };
      snap.alerts.push(
        limit
          ? {
              kind: 'limit',
              message: limit.resetAt
                ? msg('Limite d’abonnement Claude atteinte : réessayez après {date}.', { date: new Date(limit.resetAt).toLocaleString('fr-FR') })
                : msg('Limite d’abonnement Claude atteinte.'),
              resetAt: limit.resetAt,
              url: lastRun.html_url,
            }
          : maxTurns
            ? {
                kind: 'max-turns',
                message: msg(
                  'Claude a atteint la limite de {turns} tours avant d’avoir fini : « Relancer Claude » le fait reprendre (ou augmentez le nombre de tours dans Réglages, puis « Appliquer aux dépôts déjà lancés »).',
                  { turns: maxTurns.turns },
                ),
                url: lastRun.html_url,
              }
            : { kind: 'claude-error', message: msg('La dernière exécution de Claude a échoué.'), url: lastRun.html_url },
      );
    }
  }
  for (const run of claudeRuns) {
    activity.push({ t: run.run_started_at ?? run.created_at, kind: 'run', text: msg('Claude a démarré'), url: run.html_url });
    if (run.status === 'completed') {
      const label =
        run.conclusion === 'success'
          ? msg('Claude a terminé')
          : msg('Claude s’est arrêté ({reason})', { reason: STOPPED[run.conclusion] ?? run.conclusion });
      activity.push({ t: run.updated_at, kind: run.conclusion === 'success' ? 'run' : 'error', text: label, url: run.html_url });
    }
  }

  // 3. Pull request and branch.
  const pulls = await gh.get(pullsPath(integ));
  // Claude's last plan names its branch: an older pull request (first version,
  // already merged) is not the one of its new work.
  const pr = snap.plan?.branch
    ? pulls.find((p) => p.head?.ref === snap.plan.branch)
    : pulls.find((p) => p.head?.ref?.startsWith('claude/'));
  let branch = pr?.head?.ref ?? snap.plan?.branch ?? null;
  if (!branch) {
    const branches = await gh.get(`${repo}/branches?per_page=100`);
    branch = branches.map((b) => b.name).filter((n) => n.startsWith('claude/')).sort().at(-1) ?? null;
  }
  snap.branch = branch;
  if (pr) {
    snap.pr = {
      number: pr.number,
      title: pr.title,
      state: pr.merged_at ? 'merged' : pr.state,
      draft: Boolean(pr.draft),
      url: pr.html_url,
      diffUrl: `${pr.html_url}/files`,
      createdAt: pr.created_at,
    };
    activity.push({ t: pr.created_at, kind: 'pr', text: msg('Pull request #{number} ouverte : {title}', { number: pr.number, title: pr.title }), url: pr.html_url });
    if (pr.merged_at) activity.push({ t: pr.merged_at, kind: 'pr', text: msg('Pull request #{number} fusionnée', { number: pr.number }), url: pr.html_url });
  }

  // 4. Commits and files of the branch.
  if (branch && branch !== base) {
    const cmp = await gh
      .get(`${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}`)
      .catch((err) => (err.status === 404 ? null : Promise.reject(err)));
    if (cmp) {
      snap.commits = (cmp.commits ?? [])
        .map((c) => ({
          sha: c.sha,
          short: c.sha.slice(0, 7),
          message: String(c.commit?.message ?? '').split('\n')[0],
          date: c.commit?.author?.date ?? c.commit?.committer?.date ?? null,
          author: c.commit?.author?.name ?? '',
          url: c.html_url,
        }))
        .reverse();
      snap.files = (cmp.files ?? []).map((f) => ({
        filename: f.filename,
        status: f.status,
        additions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
      }));
      snap.totals = snap.files.reduce(
        (t, f) => ({ additions: t.additions + f.additions, deletions: t.deletions + f.deletions }),
        { additions: 0, deletions: 0 },
      );
      for (const c of snap.commits) activity.push({ t: c.date, kind: 'commit', text: msg('Commit {sha} : {message}', { sha: c.short, message: c.message }), url: c.url });
    }
  }

  // 5. CI on the head of the branch (or of the PR).
  const headSha = pr?.state === 'open' ? pr.head?.sha : snap.commits[0]?.sha;
  if (headSha) {
    const runs = (await gh.get(`${repo}/actions/runs?head_sha=${headSha}&per_page=20`)).workflow_runs ?? [];
    // A pull request opened by Claude (GITHUB_TOKEN, github-actions[bot]) gets a CI run
    // « awaiting approval from a maintainer » (conclusion action_required): it never runs
    // by itself. Ignored here, so the CI is started by ensureBranchCi with the user's token.
    const ci = runs.find((r) => r.path?.startsWith(CI_WORKFLOW) && r.conclusion !== 'action_required');
    if (ci) {
      snap.ci = { ...runView(ci), headSha, failures: [] };
      if (ci.conclusion === 'failure') {
        const jobs = await jobsOf(gh, repo, ci, memo);
        snap.ci.failures = jobs
          .filter((j) => j.conclusion === 'failure')
          .map((j) => {
            const step = (j.steps ?? []).find((st) => st.conclusion === 'failure');
            return { job: j.name, step: step?.name ?? null, url: j.html_url ?? ci.html_url };
          });
        const failures = snap.ci.failures.map((f) => `${f.job}${f.step ? ` → ${f.step}` : ''}`).join(' ; ');
        snap.alerts.push({
          kind: 'tests',
          message: failures ? msg('CI en échec : {failures}.', { failures }) : msg('CI en échec : voir le détail.'),
          url: ci.html_url,
        });
      }
      if (ci.status === 'completed') {
        activity.push({
          t: ci.updated_at,
          kind: ci.conclusion === 'success' ? 'ci' : 'error',
          text:
            ci.conclusion === 'success'
              ? msg('CI réussie sur {sha}', { sha: headSha.slice(0, 7) })
              : msg('CI en échec sur {sha}', { sha: headSha.slice(0, 7) }),
          url: ci.html_url,
        });
      }
    } else {
      snap.ci = { status: 'none', headSha, failures: [] };
    }
  }

  snap.activity = activity
    .filter((a) => a.t)
    .sort((a, b) => String(b.t).localeCompare(String(a.t)))
    .slice(0, MAX_ACTIVITY);
  return snap;
}

/**
 * Claude's last runs (workflow claude.yml), newest first. No call for a
 * repository without Claude: its 404 would be counted in the quota each time
 * (GitHub gives no ETag on a 404).
 */
export async function claudeRunsOf(gh, integ) {
  if (integ.claude === false) return [];
  return gh
    .get(`/repos/${integ.owner}/${integ.repoName}/actions/workflows/claude.yml/runs?per_page=5`, { missFor: MISS_MS })
    .then((d) => d.workflow_runs ?? [])
    .catch((err) => (err.status === 404 ? [] : Promise.reject(err)));
}

function excerpt(body) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim();
  return text.length > 140 ? `${text.slice(0, 139)}…` : text;
}

/** Jobs of a workflow run; those of a finished run never change: read once. */
async function jobsOf(gh, repo, run, memo) {
  memo.jobs ??= new Map();
  if (memo.jobs.has(run.id)) return memo.jobs.get(run.id);
  const live = memo.liveJobs;
  if (run.status !== 'completed' && live?.id === run.id && Date.now() - live.at < LIVE_JOBS_MS) return live.jobs;
  const jobs = (await gh.get(`${repo}/actions/runs/${run.id}/jobs`)).jobs ?? [];
  if (run.status === 'completed') {
    memo.jobs.set(run.id, jobs);
    if (memo.liveJobs?.id === run.id) delete memo.liveJobs;
    if (memo.jobs.size > 20) memo.jobs.delete(memo.jobs.keys().next().value);
  } else {
    memo.liveJobs = { id: run.id, at: Date.now(), jobs };
  }
  return jobs;
}

/** Why Claude's failed run stopped, read once per job in its log: { limit, maxTurns }. */
async function failureOf(gh, repo, jobs, memo) {
  memo.logs ??= new Map();
  for (const job of jobs.filter((j) => j.conclusion === 'failure')) {
    if (!memo.logs.has(job.id)) {
      const log = await gh
        .request('GET', `${repo}/actions/jobs/${job.id}/logs`, { raw: true, accept: '*/*' })
        .then((r) => String(r.data ?? '').slice(-200_000))
        .catch(() => '');
      memo.logs.set(job.id, { limit: detectUsageLimit(log), maxTurns: detectMaxTurns(log) });
    }
    const found = memo.logs.get(job.id);
    if (found.limit || found.maxTurns) return found;
  }
  return { limit: null, maxTurns: null };
}

/**
 * Why a completed Claude run stopped: { reason: 'limit', resetAt } |
 * { reason: 'max-turns', turns } | { reason: 'error' }; null when it succeeded.
 */
export async function claudeStop(gh, integ, run, memo = {}) {
  if (!run || run.status !== 'completed' || run.conclusion !== 'failure') return null;
  const repo = `/repos/${integ.owner}/${integ.repoName}`;
  const jobs = await jobsOf(gh, repo, run, memo);
  const { limit, maxTurns } = await failureOf(gh, repo, jobs, memo);
  if (limit) return { reason: 'limit', resetAt: limit.resetAt };
  if (maxTurns) return { reason: 'max-turns', turns: maxTurns.turns };
  return { reason: 'error' };
}

/**
 * Pushes from GITHUB_TOKEN do not start other workflows: the CI of Claude's
 * branch is started here (workflow_dispatch added at launch), once per commit.
 * Returns true when a run was requested.
 */
export async function ensureBranchCi(gh, integ, snap, memo = {}) {
  if (!snap.branch || !snap.ci || snap.ci.status !== 'none' || !snap.ci.headSha) return false;
  memo.dispatched ??= new Set();
  if (memo.dispatched.has(snap.ci.headSha)) return false;
  memo.dispatched.add(snap.ci.headSha);
  await gh.post(`/repos/${integ.owner}/${integ.repoName}/actions/workflows/ci.yml/dispatches`, { ref: snap.branch });
  return true;
}
