// -----------------------------------------------------------------------------
// Constants and small helpers shared by the parts of the application.
// -----------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));
// Single source of the version: package.json (bumped by the Release workflow).
export const APP_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

// Real launches (creating things on GitHub) can be switched off here.
export const REAL_LAUNCH_READY = true;

// Slim card for the browser: only what the dashboard shows.
export function card(item) {
  return {
    key: item.key,
    id: item.id ?? null,
    name: item.name,
    status: item.status,
    unknownStatus: item.unknownStatus || undefined,
    reservedLocally: item.reservedLocally || undefined,
    prio: item.prio || undefined,
    categories: item.categories,
    rawCategory: item.rawCategory || undefined,
    access: item.access || undefined,
    noHardware: item.noHardware || undefined,
    docUrl: item.docUrl || undefined,
    repo: item.repo || undefined,
    author: item.author || undefined,
    gladysName: item.gladysName || undefined,
    description: item.description || undefined,
    installs: item.installs || undefined,
    notes: item.notes?.length ? item.notes : undefined,
    similar: item.similar || undefined,
    source: item.source,
  };
}
