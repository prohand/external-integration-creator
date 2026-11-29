// -----------------------------------------------------------------------------
// « Issues et PR » page: the open issues and pull requests of the integrations
// (own repositories and those in collaboration), read with GitHub's search:
// one query per owner of repositories and per kind (GitHub now refuses a query
// without « is:issue » or « is:pr » : 422). The search has its own quota (30
// calls a minute), apart from the 5 000 calls an hour of the rest of the API.
// Security rule: only the repositories of the integrations (named gladys-…)
// are kept; the other results of an owner are dropped at once.
// -----------------------------------------------------------------------------

import { isGladysRepoName } from '../github.js';
import { IMPORT_ISSUE_TITLE } from './import.js';

const MAX_PAGES = 3; // 300 results per owner
const PER_PAGE = 100;

/** "owner/repo" of a search result (from its repository_url). */
function repoOf(item) {
  const m = /\/repos\/([^/]+)\/([^/]+)$/.exec(String(item.repository_url ?? ''));
  return m ? `${m[1]}/${m[2]}` : null;
}

/** One page of the open issues and pull requests of `owner` matching `filter` (GitHub search). */
export async function searchOpen(gh, owner, page, filter = '') {
  const query = (qualifier) =>
    gh.get(`/search/issues?q=${encodeURIComponent(`is:open archived:false ${filter ? `${filter} ` : ''}${qualifier}:${owner}`)}&sort=updated&order=desc&per_page=${PER_PAGE}&page=${page}`);
  try {
    return await query('user');
  } catch (err) {
    if (err.status !== 422) throw err;
    return query('org'); // an organization not matched by user:
  }
}

// GitHub asks for one kind per query (« Query must include 'is:issue' or 'is:pull-request' »).
const KINDS = ['is:issue', 'is:pr'];

/** "owner/repo" (lower case) of the repositories of `owner` with an open pull request of Dependabot. */
export async function dependabotRepos(gh, owner) {
  const repos = new Set();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const res = await searchOpen(gh, owner, page, 'is:pr author:app/dependabot');
    const list = Array.isArray(res?.items) ? res.items : [];
    for (const it of list) {
      const full = repoOf(it);
      if (full) repos.add(full.toLowerCase());
    }
    if (list.length < PER_PAGE) break;
  }
  return repos;
}

/**
 * Open issues and pull requests of `integrations`, most recently updated first.
 * @param {import('../github.js').GitHub} gh
 * @param {object[]} integrations - real integrations ({ id, owner, repoName, displayName, issueNumber })
 * @returns {{ items: object[], partial: boolean, hiddenTracking: number }}
 */
export async function openThreads(gh, integrations) {
  const byRepo = new Map(integrations.map((i) => [`${i.owner}/${i.repoName}`.toLowerCase(), i]));
  const owners = [...new Set(integrations.map((i) => String(i.owner).toLowerCase()))].sort();
  const items = [];
  let partial = false;
  let hiddenTracking = 0;
  for (const owner of owners) {
    for (const kind of KINDS) for (let page = 1; page <= MAX_PAGES; page += 1) {
      const res = await searchOpen(gh, owner, page, kind);
      const list = Array.isArray(res?.items) ? res.items : [];
      if (res?.incomplete_results) partial = true;
      for (const it of list) {
        const full = repoOf(it);
        const integ = full && byRepo.get(full.toLowerCase());
        if (!integ || !isGladysRepoName(integ.repoName)) continue;
        // The app's own tracking issue (requests to Claude): not a conversation to follow.
        if (!it.pull_request && (it.number === integ.issueNumber || it.title === IMPORT_ISSUE_TITLE)) {
          hiddenTracking += 1;
          continue;
        }
        const author = it.user?.login ?? '';
        items.push({
          id: `${full}#${it.number}`,
          repo: full,
          integrationId: integ.id,
          displayName: integ.displayName,
          number: it.number,
          title: String(it.title ?? ''),
          kind: it.pull_request ? 'pr' : 'issue',
          draft: Boolean(it.draft),
          author,
          bot: it.user?.type === 'Bot' || /\[bot\]$/.test(author),
          association: it.author_association ?? null,
          comments: Number(it.comments) || 0,
          labels: (Array.isArray(it.labels) ? it.labels : []).slice(0, 5).map((l) => ({ name: String(l.name ?? ''), color: /^[0-9a-f]{6}$/i.test(l.color) ? l.color : null })),
          createdAt: it.created_at ?? null,
          updatedAt: it.updated_at ?? it.created_at ?? null,
          url: it.html_url,
        });
      }
      if (list.length < PER_PAGE) break;
      if (page === MAX_PAGES) partial = true;
    }
  }
  items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { items, partial, hiddenTracking };
}
