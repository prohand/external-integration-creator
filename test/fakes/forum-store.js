// Fake Discourse forum and fake Gladys store catalog.

import { constants, publicEncrypt, randomBytes } from 'node:crypto';
import { startFake } from './server.js';

/** Discourse-like HTML of a Markdown post (lists and paragraphs only). */
function cook(raw) {
  const out = [];
  let list = false;
  for (const line of String(raw).split('\n')) {
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item && !list) out.push('<ul>');
    if (!item && list) out.push('</ul>');
    list = Boolean(item);
    if (item) out.push(`<li>${item[1]}</li>`);
    else if (line.trim()) out.push(`<p>${line}</p>`);
  }
  if (list) out.push('</ul>');
  return out.join('\n');
}

export async function startFakeForum({ topics = [], posts = [], username = 'alice' } = {}) {
  const keys = new Map(); // user api key -> { username, clientId }
  const user = (headers) => keys.get(headers['user-api-key']);
  const fake = await startFake(({ method, path, query, headers, body }) => {
    if (method === 'GET' && path === '/search.json') {
      const q = (query.get('q') ?? '').toLowerCase();
      const topic = /topic:(\d+)/.exec(q)?.[1];
      const words = q.replace(/in:title|topic:\d+/g, '').split(/\s+/).filter(Boolean);
      if (topic) {
        const posts = fake.posts.filter((p) => p.topic_id === Number(topic) && words.some((w) => p.raw.toLowerCase().includes(w)));
        return { body: { posts: posts.map((p) => ({ ...p, blurb: p.raw.slice(0, 100) })), topics: [] } };
      }
      const hits = fake.topics.filter((t) => words.some((w) => t.title.toLowerCase().includes(w)));
      return { body: { topics: hits } };
    }
    // Topic content (posts rendered like Discourse: "- x" lists become <ul><li>).
    let m = /^\/t\/(\d+)\.json$/.exec(path);
    if (method === 'GET' && m) {
      fake.topicReads = (fake.topicReads ?? 0) + 1;
      const all = topicPosts(Number(m[1]));
      return { body: { post_stream: { stream: all.map((p) => p.id), posts: all.slice(0, 2) } } };
    }
    m = /^\/t\/(\d+)\/posts\.json$/.exec(path);
    if (method === 'GET' && m) {
      const ids = query.getAll('post_ids[]').map(Number);
      fake.postsAsked = (fake.postsAsked ?? 0) + ids.length;
      return { body: { post_stream: { posts: topicPosts(Number(m[1])).filter((p) => ids.includes(p.id)) } } };
    }
    m = /^\/posts\/(\d+)\.json$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      const post = fake.posts.find((p) => p.topic_id * 10_000 + p.post_number === id);
      if (!post) return { status: 404, body: { errors: ['Not found'] } };
      if (method === 'GET') return { body: { id, post_number: post.post_number, username: post.username, raw: post.raw } };
      if (method === 'PUT') {
        const u = user(headers);
        if (!u || u.username !== post.username) return { status: 403, body: { errors: ['Interdit'] } };
        post.raw = body.post.raw;
        delete post.cooked; // shown again from the new raw
        fake.edits = (fake.edits ?? 0) + 1;
        return { body: { post: { id, post_number: post.post_number } } };
      }
    }
    if (method === 'GET' && path === '/categories.json') {
      return {
        body: {
          category_list: {
            categories: [
              { id: 32, name: 'Configuration' },
              { id: 33, name: 'Development', subcategory_list: [{ id: 99, name: 'Sub' }] },
            ],
          },
        },
      };
    }
    if (method === 'GET' && path === '/session/current.json') {
      const u = user(headers);
      return u ? { body: { current_user: { username: u.username } } } : { status: 404, body: {} };
    }
    if (method === 'POST' && path === '/user-api-key/revoke') {
      keys.delete(headers['user-api-key']);
      return { body: { success: 'OK' } };
    }
    if (method === 'POST' && path === '/posts.json') {
      const u = user(headers);
      if (!u) return { status: 403, body: { errors: ['Clé invalide'] } };
      if (body.topic_id) {
        // Like Discourse: at most `maxConsecutive` replies in a row from the same person.
        const inTopic = fake.posts.filter((p) => p.topic_id === body.topic_id).sort((a, b) => a.post_number - b.post_number);
        const tail = inTopic.slice(-fake.maxConsecutive);
        if (fake.refuseConsecutive || (tail.length === fake.maxConsecutive && tail.every((p) => p.username === u.username))) {
          return { status: 422, body: { errors: [`Seules ${fake.maxConsecutive} réponses consécutives sont autorisées. Veuillez modifier votre réponse précédente ou attendre que quelqu'un vous réponde.`] } };
        }
        const number = 1 + fake.posts.filter((p) => p.topic_id === body.topic_id).length;
        const post = { topic_id: body.topic_id, post_number: number, raw: body.raw, username: u.username, created_at: new Date().toISOString() };
        fake.posts.push(post);
        return { body: { ...post, topic_slug: 'integrations-candidates' } };
      }
      const id = 1000 + fake.topics.length;
      const slug = body.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      fake.topics.push({ id, title: body.title, slug, raw: body.raw, category: body.category, user: u.username });
      return { body: { topic_id: id, topic_slug: slug } };
    }
    return undefined;
  });
  fake.topics = [...topics];
  fake.posts = [...posts];
  fake.maxConsecutive = Infinity; // a test sets 3, like the real forum
  const topicPosts = (topicId) =>
    fake.posts
      .filter((p) => p.topic_id === topicId)
      .map((p) => ({ id: topicId * 10_000 + p.post_number, cooked: p.cooked ?? cook(p.raw), ...p }));
  fake.keys = keys;

  /**
   * What the user does on the forum: approve the request of `url`.
   * Returns the code Discourse shows (Base64 with line breaks, like encode64).
   */
  fake.approve = (url, { padding, as = username } = {}) => {
    const params = new URL(url).searchParams;
    const key = randomBytes(16).toString('hex');
    keys.set(key, { username: as, clientId: params.get('client_id') });
    const json = JSON.stringify({ key, nonce: params.get('nonce'), push: false, api: 4 });
    const mode = padding ?? params.get('padding') ?? 'pkcs1';
    const encrypted =
      mode === 'oaep'
        ? publicEncrypt({ key: params.get('public_key'), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, Buffer.from(json))
        : publicEncrypt({ key: params.get('public_key'), padding: constants.RSA_PKCS1_PADDING }, Buffer.from(json));
    return encrypted.toString('base64').replace(/(.{60})/g, '$1\n');
  };
  return fake;
}

export async function startFakeStore({ integrations = [], rejected = [] } = {}) {
  const fake = await startFake(({ path }) => {
    if (path === '/index-lite.json') return { body: { index_format: 1, integrations: fake.integrations } };
    if (path === '/rejected.json') return { body: fake.rejected };
    return undefined;
  });
  fake.integrations = integrations;
  fake.rejected = rejected;
  return fake;
}

/** Store entry shaped like index-lite.json. */
export function storeEntry(owner, repo, name, keywords = []) {
  return {
    store_slug: `${owner}/${repo}`,
    repo_url: `https://github.com/${owner}/${repo}`,
    manifest: { name, keywords },
  };
}

/** Fake ghcr.io: anonymous token, then the manifest (public images only). */
export async function startFakeGhcr() {
  const fake = await startFake(({ method, path, query, headers }) => {
    if (path === '/token') {
      const repo = /repository:([^:]+):pull/.exec(query.get('scope') ?? '')?.[1];
      return { body: { token: `anon-${repo}` } };
    }
    const m = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(path);
    if (m && (method === 'HEAD' || method === 'GET')) {
      const ok = fake.public.has(m[1]) && headers.authorization === `Bearer anon-${m[1]}`;
      return ok ? { body: {} } : { status: 401, body: { errors: [{ code: 'UNAUTHORIZED' }] } };
    }
    return undefined;
  });
  fake.public = new Set();
  return fake;
}
