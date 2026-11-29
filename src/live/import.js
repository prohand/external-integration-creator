// -----------------------------------------------------------------------------
// Integrations not launched from this app (« Importer des dépôts existants »):
// the Gladys integrations of the GitHub account or organization are found by
// their manifest, then added to « Mes intégrations » as if launched here, so
// that « Demander à Claude », « Terminer », the publication and the forum
// messages work for them too.
// -----------------------------------------------------------------------------

import { MANIFEST } from './features.js';
import { isGladysRepoName } from '../github.js';

// Security rule: only repositories named gladys-… are looked at. GitHub lists
// return every repository: the others are dropped at once, never shown nor read.
const MAX_PAGES = 10; // 1000 repositories
const PARALLEL = 8; // manifests read at the same time
export const IMPORT_ISSUE_TITLE = 'Suivi External Integration Studio';

/** Name of the manifest: a string, or the French / English text. */
function manifestName(manifest, fallback) {
  const name = manifest?.name;
  if (typeof name === 'string' && name.trim()) return name.trim();
  if (name && typeof name === 'object') return String(name.fr || name.en || Object.values(name)[0] || fallback).trim();
  return fallback;
}

function parseManifest(text) {
  try {
    const value = JSON.parse(String(text ?? ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Fields of a repository kept from GitHub lists. A full repository object is
 * about 6 KB (dozens of URLs): kept whole, 1000 of them overflow the small heap
 * of the app (Dockerfile) and crash it.
 */
function slimRepo(r) {
  return {
    name: r.name,
    full_name: r.full_name,
    owner: { login: r.owner?.login },
    private: r.private,
    archived: r.archived,
    fork: r.fork,
    default_branch: r.default_branch,
    html_url: r.html_url,
    pushed_at: r.pushed_at,
    permissions: r.permissions,
  };
}

/** Every page of a GitHub list (MAX_PAGES at most); `keep` filters and slims each item. */
async function allPages(gh, path, all = [], keep = (x) => x) {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const list = await gh.get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    if (!Array.isArray(list) || !list.length) break;
    for (const item of list) {
      const kept = keep(item);
      if (kept) all.push(kept);
    }
    if (list.length < 100) break;
  }
  return all;
}

/** Security rule and memory: only gladys-… repositories are kept, slimmed. */
const keepGladysRepo = (r) => (isGladysRepoName(r?.name) ? slimRepo(r) : null);

/** Repositories of `owner` (organization, else the user of the token). */
async function listRepos(gh, owner) {
  const all = [];
  const pages = (path) => allPages(gh, path, all, keepGladysRepo);
  try {
    await pages(`/orgs/${encodeURIComponent(owner)}/repos?type=all`);
  } catch (err) {
    if (err.status !== 404) throw err;
    // A user account: its own repositories (private ones included).
    await pages('/user/repos?affiliation=owner');
  }
  return all.filter((r) => String(r.owner?.login ?? '').toLowerCase() === owner.toLowerCase());
}

/**
 * Gladys integrations of `owner` not in « Mes intégrations » yet: name in
 * gladys-…, or a Gladys topic, and a manifest on the default branch.
 * `skipped`: the other gladys-… repositories, with the reason.
 * @param {import('../github.js').GitHub} gh
 * @param {Set<string>} known - "owner/repo" in lower case, already in the app
 */
export async function findCandidates(gh, owner, known) {
  return gladysOf(gh, await listRepos(gh, owner), known);
}

/**
 * Gladys integrations of other accounts on which the user of the token can
 * push (collaborator, member of the organization), not in the app yet.
 * @param {import('../github.js').GitHub} gh
 * @param {string} owner - the target account, listed by findCandidates
 */
export async function findShared(gh, owner, known) {
  const all = await allPages(gh, '/user/repos?affiliation=collaborator,organization_member&sort=full_name', [], keepGladysRepo);
  const target = String(owner ?? '').toLowerCase();
  const canPush = (r) => r.permissions?.push || r.permissions?.admin || r.permissions?.maintain;
  // Every gladys-… repository seen is either offered or listed with the reason: never dropped silently.
  const why = (r) => {
    if (String(r.owner?.login ?? '').toLowerCase() === target) return 'du compte cible : voir l’onglet « Mon compte »';
    if (known.has(String(r.full_name).toLowerCase())) return 'déjà dans Mes intégrations';
    if (r.archived) return 'archivé';
    if (r.fork) return 'fork';
    if (!canPush(r)) return 'lecture seule : il faut le droit d’écriture (demandez-le au propriétaire)';
    return null;
  };
  const notOffered = [];
  const rest = [];
  for (const r of all) {
    const reason = why(r);
    if (reason) notOffered.push({ repo: `${r.owner.login}/${r.name}`, reason });
    else rest.push(r);
  }
  const found = await gladysOf(gh, rest, known);
  return { ...found, seen: all.length, skipped: [...found.skipped, ...notOffered] };
}

/** gladys-… repositories that have a manifest; `skipped`: the others, with the reason. */
async function gladysOf(gh, list, known) {
  const repos = list
    .filter((r) => isGladysRepoName(r.name))
    .filter((r) => !r.archived && !r.fork && !known.has(String(r.full_name).toLowerCase()));
  // Every repository is checked (no limit), a few at a time.
  const read = new Array(repos.length);
  let next = 0;
  const worker = async () => {
    while (next < repos.length) {
      const i = next++;
      const repo = repos[i];
      read[i] = await gh
        .readFile(repo.owner.login, repo.name, MANIFEST, repo.default_branch)
        .then((text) => ({ text }))
        .catch((err) => ({ error: err.message }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, repos.length) }, worker));
  const out = [];
  const skipped = [];
  for (const [i, repo] of repos.entries()) {
    const { text, error } = read[i];
    const full = `${repo.owner.login}/${repo.name}`;
    if (error) {
      skipped.push({ repo: full, reason: `lecture du manifeste impossible : ${error}` });
      continue;
    }
    const manifest = parseManifest(text);
    if (!manifest) {
      skipped.push({ repo: full, reason: text === null ? `pas de ${MANIFEST}` : `${MANIFEST} illisible` });
      continue;
    }
    out.push({
      owner: repo.owner.login,
      repoName: repo.name,
      displayName: manifestName(manifest, repo.name),
      version: typeof manifest.version === 'string' ? manifest.version : null,
      private: Boolean(repo.private),
      url: repo.html_url,
      pushedAt: repo.pushed_at ?? null,
    });
  }
  return { candidates: out, skipped };
}

/**
 * Invitations to collaborate waiting for the user of the token, Gladys
 * repositories (gladys-… name) first.
 * @param {import('../github.js').GitHub} gh
 */
export async function listInvitations(gh) {
  const list = (await allPages(gh, '/user/repository_invitations')).filter((inv) => isGladysRepoName(inv.repository?.name));
  return list
    .map((inv) => ({
      id: inv.id,
      repo: inv.repository?.full_name ?? '',
      repoName: inv.repository?.name ?? '',
      owner: inv.repository?.owner?.login ?? '',
      private: Boolean(inv.repository?.private),
      inviter: inv.inviter?.login ?? null,
      permissions: inv.permissions ?? null,
      createdAt: inv.created_at ?? null,
      expired: Boolean(inv.expired),
      url: inv.html_url ?? (inv.repository?.html_url ? `${inv.repository.html_url}/invitations` : null),
      gladys: /^gladys-/i.test(inv.repository?.name ?? ''),
    }))
    .sort((a, b) => Number(b.gladys) - Number(a.gladys) || a.repo.localeCompare(b.repo));
}

// Waits before a new try (seconds): GitHub sometimes answers 502/503 or a
// « secondary rate limit » when several invitations are accepted in a row.
// The request stays open meanwhile: no long wait, or a reverse proxy may cut it (502/504).
export const ACCEPT_RETRY_DELAYS = [3, 10];
const MAX_WAIT_SECONDS = 15;

/** A temporary GitHub failure, worth a new try: 5xx, network, secondary rate limit. */
function temporary(err) {
  return !err.status || err.status >= 500 || Boolean(err.retryAfter);
}

/**
 * Accepts the invitation `id` of the user of the token. A temporary failure is
 * tried again after a pause; a 404 on a new try means the first one went
 * through (GitHub accepted it, then failed to answer).
 */
export async function acceptInvitation(gh, id, { delays = ACCEPT_RETRY_DELAYS, sleep = (s) => new Promise((r) => setTimeout(r, s * 1000)) } = {}) {
  const path = `/user/repository_invitations/${encodeURIComponent(id)}`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await gh.request('PATCH', path, { allow: attempt ? [404] : [] });
      return;
    } catch (err) {
      if (attempt >= delays.length || !temporary(err)) throw err;
      const wait = err.retryAfter ?? delays[attempt];
      if (wait > MAX_WAIT_SECONDS) throw err; // « réessayez dans N s »: the person tries again later
      await sleep(wait);
    }
  }
}

/**
 * Fields of the integration for one repository: name and descriptions from
 * the manifest, last GitHub release (already published: the next one is an
 * update), Claude when the repository has claude.yml, and a tracking issue
 * for the requests to Claude (created without @claude: nothing starts).
 * @param {import('../github.js').GitHub} gh
 */
export async function importFields(gh, owner, repoName, { createIssue = true } = {}) {
  const repoPath = `/repos/${owner}/${repoName}`;
  const repo = await gh.get(repoPath);
  const branch = repo.default_branch || 'main';
  const manifest = parseManifest(await gh.readFile(owner, repoName, MANIFEST, branch));
  if (!manifest) throw new Error(`${MANIFEST} absent ou illisible sur ${branch}.`);
  const { status: relStatus, data: rel } = await gh.request('GET', `${repoPath}/releases/latest`, { allow: [404] });
  const release =
    relStatus === 200 && rel?.tag_name
      ? {
          version: String(rel.tag_name).replace(/^v/, ''),
          at: rel.published_at ?? rel.created_at ?? new Date().toISOString(),
          image: typeof manifest.docker_image === 'string' ? manifest.docker_image : null,
          runUrl: null,
          imported: true,
          name: manifestName(manifest, repoName),
          description: manifest.description && typeof manifest.description === 'object' ? manifest.description : null,
        }
      : null;
  const claudeYml = await gh.readFile(owner, repoName, '.github/workflows/claude.yml', branch);
  const claude = claudeYml !== null;
  let issue = null;
  if (claude) {
    const issues = await gh.get(`${repoPath}/issues?state=all&per_page=100`).catch(() => []);
    const found = (Array.isArray(issues) ? issues : []).find((i) => !i.pull_request && i.title === IMPORT_ISSUE_TITLE);
    if (found) {
      issue = { number: found.number, url: found.html_url };
    } else if (createIssue) {
      const { data } = await gh.post(`${repoPath}/issues`, {
        title: IMPORT_ISSUE_TITLE,
        body:
          'Issue de suivi des demandes à Claude envoyées depuis External Integration Studio ' +
          '(déclencheurs, actions de scène, widgets, traductions…).\n\n---\n_Créée à l’import du dépôt dans External Integration Studio._\n',
      });
      issue = { number: data.number, url: data.html_url };
    }
  }
  const description = manifest.description && typeof manifest.description === 'object' ? manifest.description : {};
  return {
    owner,
    repoName,
    displayName: manifestName(manifest, repoName),
    description,
    categories: Array.isArray(manifest.categories) ? manifest.categories : [],
    defaultBranch: branch,
    createdAt: repo.created_at ?? new Date().toISOString(),
    claude,
    issueNumber: issue?.number ?? null,
    release,
    links: {
      repo: repo.html_url,
      ...(issue ? { issue: issue.url } : {}),
      ...(release ? { release: `${repo.html_url}/releases/tag/${rel.tag_name}` } : {}),
    },
    // Already published before the import: the next version is announced as an update.
    forum: release ? { released: { version: release.version, at: release.at, imported: true } } : {},
  };
}
