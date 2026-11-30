#!/usr/bin/env node
// -----------------------------------------------------------------------------
// Checks against the REAL GitHub what the tests can only check against a fake
// one. Read-only: nothing is created, changed or deleted.
//
//   GITHUB_TOKEN=github_pat_… npm run real-check -- owner/gladys-my-integration
//
// The repository must be named gladys-… and have gladys-assistant-integration.json
// on its default branch. Exit code 1 when a check fails.
// -----------------------------------------------------------------------------

import { GitHub } from '../src/github.js';
import { createdSince, dependabotRepos, searchOpen } from '../src/live/inbox.js';

const MANIFEST = 'gladys-assistant-integration.json';
const GREEN = ['success', 'skipped', 'neutral'];
const [full] = process.argv.slice(2);
const token = process.env.GITHUB_TOKEN;
if (!token || !/^[^/]+\/gladys-[^/]+$/i.test(full ?? '')) {
  process.stderr.write('Usage : GITHUB_TOKEN=… npm run real-check -- propriétaire/gladys-mon-integration\n');
  process.exit(2);
}
const [owner, repo] = full.split('/');
const gh = new GitHub({ apiUrl: (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''), token, onlyGladys: true, source: 'real-check' });

let failed = 0;
const say = (mark, text) => process.stdout.write(`${mark} ${text}\n`);
async function check(title, fn) {
  try {
    const note = await fn();
    say('OK    ', `${title}${note ? ` — ${note}` : ''}`);
  } catch (err) {
    failed += 1;
    say('ÉCHEC ', `${title} — ${err.message}`);
  }
}
const expect = (ok, message) => {
  if (!ok) throw new Error(message);
};

let branch = 'main';

await check('Jeton : compte lu', async () => `compte ${(await gh.get('/user')).login}`);

await check('Dépôt lu', async () => {
  const data = await gh.get(`/repos/${owner}/${repo}`);
  branch = data.default_branch || 'main';
  return `branche par défaut ${branch}`;
});

await check('Lecture inchangée : 304, non comptée dans le quota', async () => {
  const before = gh.quota()?.remaining;
  const second = await gh.request('GET', `/repos/${owner}/${repo}`);
  expect(second.cached, 'la seconde lecture n’est pas revenue en 304');
  const after = gh.quota()?.remaining;
  expect(before === undefined || after === before, `quota passé de ${before} à ${after}`);
  return `quota REST restant ${after ?? 'inconnu'}`;
});

await check('Un 404 n’a pas d’ETag (d’où la mémoire de 10 minutes)', async () => {
  const res = await gh.request('GET', `/repos/${owner}/${repo}/contents/fichier-absent-real-check.txt`, { allow: [404] });
  expect(res.status === 404, `statut ${res.status}`);
  return res.headers.get('etag') ? 'ATTENTION : GitHub donne maintenant un ETag sur un 404' : 'confirmé';
});

await check('Lecture groupée (GraphQL) : même texte que la lecture simple', async () => {
  const rest = await gh.readFile(owner, repo, MANIFEST, branch);
  expect(rest !== null, `${MANIFEST} absent sur ${branch}`);
  const [byBranch, byHead, absent, noRepo] = await gh.readFiles([
    { owner, repo, path: MANIFEST, ref: branch },
    { owner, repo, path: MANIFEST, ref: 'HEAD' },
    { owner, repo, path: 'fichier-absent-real-check.txt', ref: branch },
    { owner, repo: 'gladys-depot-absent-real-check', path: MANIFEST, ref: 'HEAD' },
  ]);
  expect(byBranch === rest, 'texte différent avec le nom de la branche (ou GraphQL refusé par ce jeton)');
  expect(byHead === rest, 'texte différent avec HEAD');
  expect(absent === null, `fichier absent : ${JSON.stringify(absent)} au lieu de null`);
  expect(noRepo === undefined, `dépôt absent : ${JSON.stringify(noRepo)} au lieu de « inconnu »`);
  const q = gh.quota('graphql');
  return q ? `quota GraphQL restant ${q.remaining} / ${q.limit}` : 'ATTENTION : quota GraphQL non lu dans les en-têtes';
});

await check('Recherche : issues et pull requests créées depuis 30 jours', async () => {
  const repos = await createdSince(gh, owner, new Date(Date.now() - 30 * 24 * 3600_000).toISOString());
  const q = gh.quota('search');
  return `${repos.size} dépôt(s)${q ? ` ; quota de recherche restant ${q.remaining} / ${q.limit}` : ' ; ATTENTION : quota de recherche non lu'}`;
});

await check('Recherche : pull requests Dependabot ouvertes', async () => `${(await dependabotRepos(gh, owner)).size} dépôt(s)`);

// Would « status:success » in the search give the same pull requests as the
// check runs read one by one (what the automatic merge does today)?
await check('Dependabot : « status:success » de la recherche = contrôles tous verts ?', async () => {
  const idOf = (it) => `${/\/repos\/(.+)$/.exec(it.repository_url ?? '')?.[1]}#${it.number}`;
  const open = ((await searchOpen(gh, owner, 1, 'is:pr author:app/dependabot')).items ?? []).filter((it) => /\/gladys-[^/]+$/i.test(it.repository_url ?? ''));
  if (!open.length) return 'aucune pull request Dependabot ouverte : rien à comparer (relancez quand il y en a)';
  const bySearch = new Set(((await searchOpen(gh, owner, 1, 'is:pr author:app/dependabot status:success')).items ?? []).map(idOf));
  const lines = [];
  let same = true;
  for (const it of open.slice(0, 20)) {
    const path = /\/repos\/(.+)$/.exec(it.repository_url)[1];
    const pr = (await gh.get(`/repos/${path}/pulls?state=open&per_page=50`)).find((p) => p.number === it.number);
    if (!pr) continue; // closed meanwhile
    const { check_runs: runs = [] } = await gh.get(`/repos/${path}/commits/${pr.head.sha}/check-runs?per_page=100`);
    const green = runs.length > 0 && runs.every((r) => r.status === 'completed' && GREEN.includes(r.conclusion));
    const found = bySearch.has(idOf(it));
    if (green !== found) same = false;
    lines.push(`         ${idOf(it)} : contrôles ${green ? 'verts' : 'pas tous verts'} (${runs.length}), recherche ${found ? 'oui' : 'non'}${green === found ? '' : '  <-- différent'}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  expect(same, 'la recherche et les contrôles ne disent pas la même chose : ne pas utiliser « status:success »');
  return `${lines.length} pull request(s) comparée(s) : identique. « status:success » peut servir.`;
});

say(failed ? '\nÉCHEC ' : '\nOK    ', failed ? `${failed} vérification(s) en échec.` : 'Tout est bon.');
process.exit(failed ? 1 : 0);
