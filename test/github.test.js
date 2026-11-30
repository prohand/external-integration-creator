import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub, describePermissions } from '../src/github.js';
import { startFakeGitHub } from './fakes/github.js';
import { checkName } from '../src/launch/checks.js';

test('a missing permission is named, with what it is used for', async () => {
  const fake = await startFakeGitHub();
  fake.addRepo('alice/r', {});
  fake.deny['PUT /repos/alice/r/subscription'] = 'watching=write';
  const gh = new GitHub({ apiUrl: fake.url, token: 'test-token' });
  try {
    await assert.rejects(gh.put('/repos/alice/r/subscription', { subscribed: true }), (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.message, 'Droit manquant sur le jeton GitHub : Watching (dans « Account permissions » du jeton) (écriture) : sert à régler le suivi (« Watch ») du nouveau dépôt et s’abonner à ses issues et pull requests.');
      return true;
    });
    await assert.rejects(new GitHub({ apiUrl: fake.url, token: 'wrong' }).put('/repos/alice/r/topics', { names: [] }), /Jeton GitHub refusé/);
    assert.equal(await gh.exists('/repos/alice/nope'), false);
    assert.equal(await gh.readFile('GladysAssistant', 'integration-template-js', 'nope.md'), null);
    assert.match(await gh.readFile('GladysAssistant', 'integration-template-js', 'docs/fr.md'), /^# /);
  } finally {
    await fake.close();
  }
});

test('dry run: writes are reported, never sent', async () => {
  const fake = await startFakeGitHub();
  const seen = [];
  const gh = new GitHub({ apiUrl: fake.url, token: 'test-token', dryRun: true, onSimulated: (c) => seen.push(`${c.method} ${c.path}`) });
  try {
    const { simulated, data } = await gh.post('/repos/x/y/issues', { title: 't' }, { simulate: { number: 1 } });
    assert.equal(simulated, true);
    assert.deepEqual(data, { number: 1 });
    assert.deepEqual(seen, ['POST /repos/x/y/issues']);
    assert.equal(fake.requests.length, 0);
  } finally {
    await fake.close();
  }
});

test('describePermissions handles several permissions', () => {
  assert.match(describePermissions('administration=write; contents=read'), /Administration \(écriture\).*; Contents \(lecture\)/);
  assert.equal(describePermissions(''), null);
});

test('an unreachable source is reported as unknown, not as free', async () => {
  const report = await checkName(
    { displayName: 'Foo', repoName: 'gladys-foo', owner: 'alice' },
    {
      board: async () => ({ columns: { exists: [], progress: [], free: [] } }),
      storeIndex: async () => {
        throw new Error('store down');
      },
      forumSearch: async () => [],
      github: { exists: async () => false },
    },
  );
  assert.equal(report.free, false);
  assert.equal(report.unknown, 1);
  assert.equal(report.conflicts, 0);
  assert.match(report.checks.find((c) => c.source === 'store').message, /store down/);
});

test('a 403 without the permission header names the usual permission of the call', async () => {
  const { guessPermission, describePermissions } = await import('../src/github.js');
  assert.equal(guessPermission('/repos/a/b/subscription'), 'watching=write');
  assert.equal(guessPermission('/repos/a/b/collaborators/guim31'), 'administration=write');
  assert.equal(guessPermission('/repos/a/b/contents/x'), null);
  assert.match(describePermissions(guessPermission('/repos/a/b/subscription')), /Watching \(dans « Account permissions » du jeton\) \(écriture\)/);
});

test('the GitHub quota of a token is followed: background work waits below the reserve', async () => {
  const { createServer } = await import('node:http');
  const { RESERVE_CALLS } = await import('../src/github.js');
  let remaining = 4200;
  const reset = Math.floor(Date.now() / 1000) + 600;
  const server = createServer((req, res) => {
    const headers = { 'content-type': 'application/json', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': String(reset), 'x-ratelimit-resource': 'core' };
    if (remaining <= 0) {
      res.writeHead(403, { ...headers, 'x-ratelimit-remaining': '0' });
      return res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
    }
    res.writeHead(200, { ...headers, 'x-ratelimit-remaining': String(remaining) });
    res.end(JSON.stringify({ login: 'alice' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const a = new GitHub({ apiUrl: url, token: 'quota-token' });
    const b = new GitHub({ apiUrl: url, token: 'quota-token', etags: true }); // same token, another client
    const other = new GitHub({ apiUrl: url, token: 'other-token' });
    assert.equal(a.quota(), null, 'nothing known before the first call');
    await a.get('/user');
    assert.deepEqual(b.quota(), { remaining: 4200, limit: 5000, resetAt: reset * 1000 }, 'shared by the clients of one token');
    assert.equal(b.lowQuota(), false);
    remaining = RESERVE_CALLS - 1;
    await a.get('/user');
    assert.equal(b.lowQuota(), true, 'below the reserve');
    assert.equal(other.lowQuota(), false, 'another token is not concerned');
    remaining = 0;
    await assert.rejects(a.get('/user'), (err) => {
      assert.match(err.message, /^Limite d'appels GitHub atteinte \(5000 par heure pour ce jeton\), réessayez après /);
      return true;
    });
    assert.equal(a.quota().remaining, 0);
    // Known to be spent: the error is given without a call (the import stops on it).
    const known = b.exhausted();
    assert.match(known.message, /^Limite d'appels GitHub atteinte/);
    assert.ok(known.rateLimit.resetAt);
    await assert.rejects(a.get('/user'), (err) => Boolean(err.rateLimit));
    assert.equal(other.exhausted(), null);
  } finally {
    server.close();
  }
});

test('calls counted in the quota are noted by source; a 304 (conditional GET) is not', async () => {
  const { createServer } = await import('node:http');
  const { callsLastHour, withSource, OTHER_SOURCE } = await import('../src/github.js');
  const server = createServer((req, res) => {
    if (req.headers['if-none-match'] === '"v1"') {
      res.writeHead(304, { 'x-ratelimit-resource': 'core' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/json', etag: '"v1"', 'x-ratelimit-resource': req.url === '/graphql' ? 'graphql' : 'core' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const gh = new GitHub({ apiUrl: url, token: 'count-token', etags: true });
    await withSource('fin automatique', async () => {
      await gh.get('/repos/a/gladys-x/pulls');
      await gh.get('/repos/a/gladys-x/pulls'); // 304: free
      await gh.request('POST', '/graphql', { body: {} }); // GraphQL: another quota
    });
    await gh.get('/user');
    assert.deepEqual(callsLastHour('count-token'), [
      { source: 'fin automatique', count: 1, free: 1 },
      { source: OTHER_SOURCE, count: 1, free: 0 },
    ]);
    assert.deepEqual(callsLastHour('another-token'), []);
  } finally {
    server.close();
  }
});

test('conditional GETs are on by default; data changed by a caller does not change what a 304 gives', async () => {
  const { createServer } = await import('node:http');
  let full = 0;
  const server = createServer((req, res) => {
    if (req.headers['if-none-match'] === '"list"') {
      res.writeHead(304);
      return res.end();
    }
    full += 1;
    res.writeHead(200, { 'content-type': 'application/json', etag: '"list"' });
    res.end(JSON.stringify([{ number: 1 }, { number: 2 }]));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const gh = new GitHub({ apiUrl: url, token: 'etag-token' });
    const first = await gh.get('/repos/a/gladys-x/pulls');
    first.reverse().push({ number: 3 });
    assert.deepEqual(await gh.get('/repos/a/gladys-x/pulls'), [{ number: 1 }, { number: 2 }]);
    assert.equal(full, 1, 'second read: 304');
  } finally {
    server.close();
  }
});

test('the answers of conditional GETs are saved to disk: after a restart, an unchanged answer is still a 304', async () => {
  const { createServer } = await import('node:http');
  const { mkdtemp, rm, stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { GithubCache, GITHUB_CACHE_FILE } = await import('../src/github-cache.js');
  let full = 0;
  const server = createServer((req, res) => {
    if (req.headers['if-none-match'] === '"v1"') {
      res.writeHead(304);
      return res.end();
    }
    full += 1;
    res.writeHead(200, { 'content-type': 'application/json', etag: '"v1"' });
    res.end(JSON.stringify({ name: 'gladys-x' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'ghcache-'));
  try {
    const before = new GithubCache(dir);
    const a = new GitHub({ apiUrl: url, token: 'disk-token' });
    before.attach('alice', a);
    await a.get('/repos/a/gladys-x');
    assert.equal(await before.save(), true);
    assert.equal(await before.save(), false, 'nothing new: not written again');
    assert.equal((await stat(join(dir, GITHUB_CACHE_FILE))).mode & 0o777, 0o600);

    // Restart: same token, the answer is reused.
    const after = new GithubCache(dir);
    const b = new GitHub({ apiUrl: url, token: 'disk-token' });
    after.attach('alice', b);
    assert.deepEqual(await b.get('/repos/a/gladys-x'), { name: 'gladys-x' });
    assert.equal(full, 1, '304 after the restart');

    // Another token: starts empty.
    const other = new GitHub({ apiUrl: url, token: 'new-token' });
    new GithubCache(dir).attach('alice', other);
    assert.equal(other.etags.size, 0);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the file of kept answers: a damaged end keeps what is before it; the 0.21.0 file is removed', async () => {
  const { mkdtemp, rm, writeFile, readFile, access } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { GithubCache, GITHUB_CACHE_FILE, parseCacheFile } = await import('../src/github-cache.js');
  const dir = await mkdtemp(join(tmpdir(), 'ghcache-'));
  try {
    await writeFile(join(dir, 'github-cache.json.gz'), 'old');
    const cache = new GithubCache(dir);
    const gh = new GitHub({ apiUrl: 'http://127.0.0.1:1', token: 'file-token' });
    cache.attach('bob', gh);
    gh.etags.set('http://x/a', '"a"', JSON.stringify({ a: 1 }));
    gh.etags.set('http://x/b', '"b"', JSON.stringify({ b: 2 }));
    assert.equal(await cache.save(), true);
    await assert.rejects(access(join(dir, 'github-cache.json.gz')), 'old file removed');

    const file = await readFile(join(dir, GITHUB_CACHE_FILE));
    assert.deepEqual(parseCacheFile(file).get('bob').entries.map(([u]) => u), ['http://x/a', 'http://x/b']);
    const damaged = parseCacheFile(file.subarray(0, file.length - 3));
    assert.deepEqual(damaged.get('bob').entries.map(([u]) => u), ['http://x/a'], 'damaged last record dropped');
    assert.equal(parseCacheFile(Buffer.from('nope')).size, 0);

    const again = new GitHub({ apiUrl: 'http://127.0.0.1:1', token: 'file-token' });
    new GithubCache(dir).attach('bob', again);
    assert.equal(again.etags.text(again.etags.get('http://x/b')), '{"b":2}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the same GET asked twice at the same time is sent once', async () => {
  const fake = await startFakeGitHub();
  fake.addRepo('alice/gladys-twice', { 'a.txt': 'hello' });
  const gh = new GitHub({ apiUrl: fake.url, token: 'test-token' });
  try {
    const before = fake.calls;
    const [a, b] = await Promise.all([gh.get('/repos/alice/gladys-twice'), gh.get('/repos/alice/gladys-twice')]);
    assert.equal(fake.calls, before + 1, 'one call for both');
    assert.equal(a.full_name, 'alice/gladys-twice');
    assert.notEqual(a, b, 'each caller has its own data');
    // Each caller keeps its own rule for errors.
    const [missing, error] = await Promise.allSettled([gh.exists('/repos/alice/gladys-nope'), gh.get('/repos/alice/gladys-nope')]);
    assert.equal(missing.value, false);
    assert.equal(error.reason.status, 404);
    // Once answered, the next one is sent again (a 304, free).
    await gh.get('/repos/alice/gladys-twice');
    assert.equal(fake.notModified, 1);
  } finally {
    await fake.close();
  }
});

test('one file of many repositories is read in one GraphQL call; what it does not give is left to readFile', async () => {
  const fake = await startFakeGitHub();
  fake.addRepo('alice/gladys-one', { 'm.json': '{"a":1}' });
  fake.addRepo('alice/gladys-two', {});
  fake.addRepo('alice/other', { 'm.json': 'secret' });
  const gh = new GitHub({ apiUrl: fake.url, token: 'test-token', onlyGladys: true });
  const items = ['gladys-one', 'gladys-two', 'gladys-gone', 'other'].map((repo) => ({ owner: 'alice', repo, path: 'm.json', ref: 'main' }));
  try {
    const before = fake.calls;
    assert.deepEqual(await gh.readFiles(items), ['{"a":1}', null, undefined, undefined]);
    assert.equal(fake.calls, before + 1);
    assert.equal(fake.fileQueries[0].n2, 'gladys-gone');
    assert.equal(fake.fileQueries[0].n3, undefined, 'a repository not named gladys-… is never asked');
    // 70 repositories: 2 calls (40 per call).
    const many = Array.from({ length: 70 }, () => items[0]);
    assert.equal((await gh.readFiles(many)).filter((t) => t === '{"a":1}').length, 70);
    assert.equal(fake.calls, before + 3);
    // GraphQL down: nothing known, no error.
    fake.graphqlDown = true;
    assert.deepEqual(await gh.readFiles(items.slice(0, 2)), [undefined, undefined]);
  } finally {
    await fake.close();
  }
});

test('a 404 is remembered a while when asked (missFor): no call meanwhile, forgotten by a write to the repository', async () => {
  const fake = await startFakeGitHub();
  fake.addRepo('alice/gladys-miss', { 'a.txt': 'hello' });
  const gh = new GitHub({ apiUrl: fake.url, token: 'test-token' });
  try {
    const opts = { missFor: 60_000 };
    assert.equal(await gh.readFile('alice', 'gladys-miss', 'nope.md', 'main', opts), null);
    const before = fake.calls;
    assert.equal(await gh.readFile('alice', 'gladys-miss', 'nope.md', 'main', opts), null);
    await assert.rejects(gh.get('/repos/alice/gladys-miss/contents/nope.md?ref=main', opts), (err) => err.status === 404);
    assert.equal(fake.calls, before, 'answered without any call');
    // Without missFor: asked for real.
    assert.equal(await gh.readFile('alice', 'gladys-miss', 'nope.md', 'main'), null);
    assert.equal(fake.calls, before + 1);
    // A write to the repository: asked again.
    await gh.put('/repos/alice/gladys-miss/topics', { names: ['x'] });
    await gh.readFile('alice', 'gladys-miss', 'nope.md', 'main', opts);
    assert.equal(fake.calls, before + 3);
    // What exists is never remembered as missing.
    assert.equal(await gh.readFile('alice', 'gladys-miss', 'a.txt', 'main', opts), 'hello');
    assert.equal(await gh.readFile('alice', 'gladys-miss', 'a.txt', 'main', opts), 'hello');
    assert.equal(fake.notModified, 1);
  } finally {
    await fake.close();
  }
});

test('secondary rate limit: a short wait is done and the call sent again; a long one stops every call until it is over', async () => {
  const { createServer } = await import('node:http');
  let hits = 0;
  let wait = '2';
  let limited = 1;
  const server = createServer((req, res) => {
    hits += 1;
    if (limited > 0) {
      limited -= 1;
      res.writeHead(403, { 'content-type': 'application/json', 'retry-after': wait });
      return res.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }));
    }
    res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-resource': 'graphql', 'x-ratelimit-remaining': '4990', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) });
    res.end('{"ok":true}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const gh = new GitHub({ apiUrl: `http://127.0.0.1:${server.address().port}`, token: 'secondary-token' });
    const waits = [];
    gh.sleep = async (ms) => waits.push(Math.round(ms / 1000));
    assert.deepEqual(await gh.get('/repos/a/gladys-x'), { ok: true });
    assert.deepEqual(waits, [2]);
    assert.equal(hits, 2);
    // Quotas other than REST are followed too (GraphQL, search).
    assert.equal(gh.quota('graphql').remaining, 4990);
    assert.equal(gh.quota(), null);

    // 60 s asked: not waited for, and nothing is sent until it is over.
    wait = '60';
    limited = 1;
    await assert.rejects(gh.get('/repos/a/gladys-x'), /réessayez dans 60 s/);
    await assert.rejects(gh.post('/repos/a/gladys-x/issues', {}), (err) => /Limite secondaire/.test(err.message) && err.retryAfter <= 60);
    assert.equal(hits, 3, 'no call while paused');
    gh.pausedUntil = Date.now() - 1;
    assert.deepEqual(await gh.get('/repos/a/gladys-x'), { ok: true });
  } finally {
    server.close();
  }
});

test('quota: answers in any order never make it go up within a window', () => {
  const gh = new GitHub({ apiUrl: 'http://127.0.0.1:1', token: 'jitter-token' });
  const reset = Math.floor(Date.now() / 1000) + 600;
  const note = (remaining, at = reset) =>
    gh.noteQuota(new Headers({ 'x-ratelimit-resource': 'graphql', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': String(at) }));
  note(4650);
  note(4660); // an older answer arriving last, or another server of GitHub
  assert.equal(gh.quota('graphql').remaining, 4650);
  note(4640);
  note(4641, reset + 1); // same window, reset a second apart
  assert.equal(gh.quota('graphql').remaining, 4640);
  // A new window: starts again from what GitHub says.
  note(4990, reset + 3600);
  assert.equal(gh.quota('graphql').remaining, 4990);
  // A late answer of the window before: ignored.
  note(4600, reset);
  assert.deepEqual([gh.quota('graphql').remaining, gh.quota('graphql').resetAt], [4990, (reset + 3600) * 1000]);
});

test('readFile: a file over 1 MB (encoding « none ») is read through download_url', async () => {
  const { GitHub } = await import('../src/github.js');
  const asked = [];
  const fake = {
    async request(method, path) {
      asked.push(path);
      if (path.startsWith('/repos/')) {
        return { status: 200, data: { encoding: 'none', content: '', size: 2_000_000, download_url: 'https://raw.example/big.json' } };
      }
      return { status: 200, data: '{"big":true}' };
    },
  };
  assert.equal(await GitHub.prototype.readFile.call(fake, 'alice', 'repo', 'package-lock.json', 'main'), '{"big":true}');
  assert.equal(asked[1], 'https://raw.example/big.json');
});
