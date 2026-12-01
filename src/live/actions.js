// -----------------------------------------------------------------------------
// GitHub Actions of the repositories against the reference (the reference
// repository of Réglages, else the official template): `uses: owner/action@v4`
// behind `@v5` there. Dependabot keeps the template up to date; the
// repositories made from it earlier stay behind.
//
// Only the versions are compared and rewritten, line by line: the rest of each
// workflow (steps added by hand, by Claude) is never touched. A version pinned
// by a commit (sha) or a branch name is left alone: only tags like v4, v4.2 or
// v4.2.1 are compared.
// -----------------------------------------------------------------------------

// Workflows of a repository made by the app: the CI and release of the template,
// and the two the app writes itself with the same action versions.
export const WORKFLOWS = ['ci.yml', 'release.yml', 'store-check.yml', 'claude.yml'].map((name) => `.github/workflows/${name}`);

// « uses: actions/checkout@v4 » (also « - uses: … », and actions in a sub-folder: owner/repo/path@v1).
const USES = /^(\s*(?:-\s+)?uses:\s*["']?)([\w.-]+\/[\w.-]+(?:\/[\w./-]+)?)@([\w.-]+)(["']?)/gm;
const VERSION = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;

/** [4, 2, 1] for "v4.2.1", [4] for "v4"; null for a sha or a branch name. */
export function versionParts(ref) {
  const m = VERSION.exec(String(ref ?? ''));
  // A long number alone is a short sha, not a version.
  if (!m || (m[2] === undefined && m[1].length > 4)) return null;
  return m.slice(1).filter((p) => p !== undefined).map(Number);
}

/**
 * Is `wanted` newer than `current`? Compared on the parts both give: "v4" covers
 * every v4.x (a floating tag), so v4.1.0 is not behind v4. False when one of
 * them is not a version tag.
 */
export function isNewer(wanted, current) {
  const a = versionParts(wanted);
  const b = versionParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/** The actions of a workflow: [{ action, ref }] (one entry per line). */
export function usedActions(yaml) {
  return [...String(yaml ?? '').matchAll(USES)].map((m) => ({ action: m[2], ref: m[3] }));
}

/** The version wanted for each action: the newest one used in the reference's workflows. Map action (lower case) -> ref. */
export function wantedVersions(texts) {
  const wanted = new Map();
  for (const text of texts) {
    for (const { action, ref } of usedActions(text)) {
      if (!versionParts(ref)) continue;
      const key = action.toLowerCase();
      if (!wanted.has(key) || isNewer(ref, wanted.get(key))) wanted.set(key, ref);
    }
  }
  return wanted;
}

/**
 * What is behind in the workflows of a repository.
 * @param {Record<string, string|null|undefined>} files - path -> text
 * @param {Map<string, string>} wanted - see wantedVersions
 * @returns {{ action: string, from: string, to: string, files: string[] }[]}
 */
export function actionsBehind(files, wanted) {
  const found = new Map();
  for (const [path, text] of Object.entries(files)) {
    for (const { action, ref } of usedActions(text)) {
      const to = wanted.get(action.toLowerCase());
      if (!to || !isNewer(to, ref)) continue;
      const key = `${action.toLowerCase()}@${ref}`;
      if (!found.has(key)) found.set(key, { action, from: ref, to, files: [] });
      if (!found.get(key).files.includes(path)) found.get(key).files.push(path);
    }
  }
  return [...found.values()].sort((a, b) => a.action.localeCompare(b.action) || a.from.localeCompare(b.from));
}

/** The workflow with its versions brought to the wanted ones (never down); the same text when nothing is behind. */
export function withWantedVersions(yaml, wanted) {
  return String(yaml ?? '').replace(USES, (line, before, action, ref, after) => {
    const to = wanted.get(action.toLowerCase());
    return to && isNewer(to, ref) ? `${before}${action}@${to}${after}` : line;
  });
}
