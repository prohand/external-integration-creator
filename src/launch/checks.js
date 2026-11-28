// -----------------------------------------------------------------------------
// Re-checks, right before (and while) launching, that nobody took the name:
// the tracker can be 30 minutes late. Sources: tracker board, store catalog,
// forum topics "Intégration externe - X", the claims ("Je prends X") of the
// community topic, and GitHub (the repository must 404).
// -----------------------------------------------------------------------------

import { namesMatch } from '../names.js';
import { claimsFor } from '../sources/forum-topic.js';

const LABELS = {
  tracker: 'Tracker communautaire',
  store: 'Store Gladys',
  forum: 'Forum',
  github: 'GitHub',
};

function result(source, ok, message, link) {
  return { source, label: LABELS[source], ok, message, link: link ?? null };
}

const repoPart = (fullName) => String(fullName ?? '').split('/').pop();

async function safely(source, fn) {
  try {
    return await fn();
  } catch (err) {
    return result(source, null, `Vérification impossible : ${err.message}`);
  }
}

/**
 * @param {object} target - { displayName, repoName, owner, ideaKey, ownRepo, forumUser }
 *   ownRepo: the repository was created by this launch (it may exist).
 *   forumUser: forum account of the person who launches (their own claims do not count).
 * @param {object} deps - { board(), storeIndex(), forumSearch(term), forumMentions(term), forumClaims(), github }
 */
export async function checkName(target, deps) {
  const { displayName, repoName, owner, ideaKey } = target;
  const fullName = owner && repoName ? `${owner}/${repoName}` : null;
  const isOurs = (repo) => fullName && repo && repo.toLowerCase() === fullName.toLowerCase();
  const sameName = (name) => namesMatch(name, displayName) || namesMatch(name, repoName);

  const checks = await Promise.all([
    safely('tracker', async () => {
      const board = await deps.board();
      const taken = [...board.columns.exists, ...board.columns.progress].filter(
        (item) => !isOurs(item.repo) && (item.key === ideaKey || sameName(item.name) || (item.repo && sameName(repoPart(item.repo)))),
      );
      if (taken.length) {
        const t = taken[0];
        return result('tracker', false, `« ${t.name} » : ${t.status}`, t.repo ? `https://github.com/${t.repo}` : t.docUrl);
      }
      return result('tracker', true, 'Libre dans le tracker');
    }),

    safely('store', async () => {
      const index = await deps.storeIndex();
      const hit = index.find(
        (e) =>
          !isOurs(e.slug) &&
          (sameName(e.name) || sameName(repoPart(e.slug)) || e.keywords.some((k) => namesMatch(k, displayName))),
      );
      return hit
        ? result('store', false, `Déjà dans le store : « ${hit.name} » (${hit.slug})`, hit.repoUrl)
        : result('store', true, 'Absente du store');
    }),

    safely('forum', async () => {
      const [topics, mentions, claims] = await Promise.all([
        deps.forumSearch(displayName),
        deps.forumMentions ? deps.forumMentions(displayName) : [],
        deps.forumClaims ? deps.forumClaims() : [],
      ]);
      const hit = topics.find((t) => sameName(t.name));
      if (hit) return result('forum', false, `Sujet existant : « ${hit.title} »`, hit.url);

      // "Je prends X" in the community topic: taken, unless by the person who launches.
      const me = String(target.forumUser ?? '').toLowerCase();
      const taken = claimsFor(claims, [displayName, repoName]);
      const others = taken.filter((c) => !me || c.username.toLowerCase() !== me);
      const describe = (c) =>
        `« ${c.text} » par ${c.username} au n° ${c.postNumber}${c.createdAt ? ` (${String(c.createdAt).slice(0, 10)})` : ''}`;
      if (others.length) {
        const check = result('forum', false, `Réservée dans le sujet du forum : ${describe(others[0])}`, others[0].url);
        if (others.length > 1) check.notes = others.slice(1, 4).map((c) => ({ text: `Aussi : ${describe(c)}`, link: c.url }));
        return check;
      }
      const check = taken.length
        ? result('forum', true, `Réservée par vous dans le sujet du forum (n° ${taken[0].postNumber})`, taken[0].url)
        : result('forum', true, 'Aucun sujet « Intégration externe » ni « Je prends » à ce nom');
      // Other mentions in the community topic: to read.
      const claimed = new Set(taken.map((c) => c.postNumber));
      const unread = mentions.filter((m) => !claimed.has(m.postNumber));
      if (unread.length && !taken.length) {
        check.notes = unread.slice(0, 3).map((m) => ({
          text: `Citée au n° ${m.postNumber} par ${m.username}${m.createdAt ? ` (${m.createdAt.slice(0, 10)})` : ''} : ${m.excerpt}`,
          link: m.url,
        }));
        check.message = `Aucune réservation à ce nom, mais citée ${unread.length} fois dans le sujet des intégrations : à vérifier`;
      }
      return check;
    }),

    safely('github', async () => {
      if (!fullName) return result('github', null, 'Compte GitHub cible non réglé (page Réglages)');
      const exists = await deps.github.exists(`/repos/${fullName}`);
      if (!exists) return result('github', true, `${fullName} est disponible`);
      if (target.ownRepo) return result('github', true, `${fullName} a été créé par ce lancement`, `https://github.com/${fullName}`);
      return result('github', false, `Le dépôt ${fullName} existe déjà`, `https://github.com/${fullName}`);
    }),
  ]);

  return {
    checks,
    conflicts: checks.filter((c) => c.ok === false).length,
    unknown: checks.filter((c) => c.ok === null).length,
    mentions: checks.reduce((n, c) => n + (c.notes?.length ?? 0), 0),
    free: checks.every((c) => c.ok === true),
  };
}
