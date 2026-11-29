// -----------------------------------------------------------------------------
// Answers kept for the conditional GETs (ETag), saved to DATA_DIR: after a
// restart (update of the app…), the first pass over every repository is
// answered 304 (free) instead of costing the full GitHub quota again.
// One file, gzip, readable by the app user only. Each client's answers are kept
// with a fingerprint of its token: another token starts empty.
// -----------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzip } from 'node:zlib';
import { log } from './log.js';

const gzipAsync = promisify(gzip);
export const GITHUB_CACHE_FILE = 'github-cache.json.gz';
export const GITHUB_CACHE_SAVE_MS = 15 * 60_000;

/** Fingerprint of a token (never the token itself on disk). */
const fingerprint = (token) => createHash('sha256').update(String(token)).digest('hex').slice(0, 16);

export class GithubCache {
  constructor(dataDir) {
    this.file = dataDir ? join(dataDir, GITHUB_CACHE_FILE) : null;
    this.saved = this.#read(); // key -> { token, entries }, until restored
    this.clients = new Map(); // key -> GitHub client
    this.saving = null;
  }

  #read() {
    if (!this.file) return new Map();
    try {
      const parsed = JSON.parse(gunzipSync(readFileSync(this.file)).toString('utf8'));
      return new Map(Object.entries(parsed?.version === 1 && parsed.clients ? parsed.clients : {}));
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn(`Réponses GitHub gardées illisibles (${this.file}), ignorées : ${err.message}`);
      return new Map();
    }
  }

  /** A new client: gets the answers saved for its key, if they were read with the same token. */
  attach(key, client) {
    this.clients.set(key, client);
    const saved = this.saved.get(key);
    this.saved.delete(key);
    if (saved && client.etags && client.token && saved.token === fingerprint(client.token)) client.etags.restore(saved.entries);
  }

  /** Writes the answers when one client has new ones (atomic: temporary file + rename). */
  save() {
    this.saving ??= this.#save().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  async #save() {
    if (!this.file) return false;
    const clients = [...this.clients].filter(([, c]) => c.etags && c.token);
    if (!clients.some(([, c]) => c.etags.dirty)) return false;
    const out = {};
    for (const [key, client] of clients) {
      out[key] = { token: fingerprint(client.token), entries: client.etags.dump() };
      client.etags.dirty = false;
    }
    const tmp = `${this.file}.tmp`;
    try {
      await writeFile(tmp, await gzipAsync(JSON.stringify({ version: 1, savedAt: new Date().toISOString(), clients: out })), { mode: 0o600 });
      await rename(tmp, this.file);
      return true;
    } catch (err) {
      for (const [, client] of clients) client.etags.dirty = true;
      log.warn(`Réponses GitHub non enregistrées : ${err.message}`);
      return false;
    }
  }
}
