// -----------------------------------------------------------------------------
// Automatic backup of state.json (the whole state of the app): one compressed
// copy a day in DATA_DIR/backups, the last BACKUP_KEEP kept (14 by default,
// 0 = off). Same disk as the data: it protects from a damaged file or a wrong
// move, not from the loss of the disk (copy the folder elsewhere for that).
// -----------------------------------------------------------------------------

import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

export const BACKUP_DIR = 'backups';
export const BACKUP_CHECK_MS = 3600_000;
const NAME = /^state-(\d{4}-\d{2}-\d{2})\.json\.gz$/;

/** "2026-11-30" in the time zone of the server (TZ). */
export function localDay(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

export class Backups {
  constructor({ dataDir, keep = 14, now = () => new Date() }) {
    this.source = join(dataDir, 'state.json');
    this.dir = join(dataDir, BACKUP_DIR);
    this.keep = keep;
    this.now = now;
    this.lastAt = null; // ms, last backup written or found
    this.lastError = null;
  }

  /** Names of the backups, oldest first. */
  async list() {
    const names = await readdir(this.dir).catch((err) => (err.code === 'ENOENT' ? [] : Promise.reject(err)));
    return names.filter((n) => NAME.test(n)).sort();
  }

  /**
   * Writes today's backup when it is not there yet, then removes the oldest
   * ones. Returns the name of the file written, or null (already done, off,
   * or nothing to save yet).
   */
  async run() {
    if (!this.keep) return null;
    try {
      const name = `state-${localDay(this.now())}.json.gz`;
      const existing = await this.list();
      let written = null;
      if (!existing.includes(name) && (await stat(this.source).catch(() => null))) {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        const tmp = join(this.dir, `${name}.tmp`);
        // state.json is replaced by a rename: the copy is always a whole file.
        await pipeline(createReadStream(this.source), createGzip(), createWriteStream(tmp, { mode: 0o600 }));
        await rename(tmp, join(this.dir, name));
        written = name;
        existing.push(name);
        existing.sort();
      }
      for (const old of existing.slice(0, Math.max(0, existing.length - this.keep))) await rm(join(this.dir, old), { force: true });
      if (existing.length) this.lastAt = written ? Date.now() : (this.lastAt ?? (await stat(join(this.dir, existing.at(-1))).then((s) => s.mtimeMs, () => null)));
      this.lastError = null;
      return written;
    } catch (err) {
      this.lastError = err.message;
      throw err;
    }
  }
}
