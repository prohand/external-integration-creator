// -----------------------------------------------------------------------------
// Scene triggers, scene actions and widgets of a launched integration, read from
// its manifest on GitHub (« Mes intégrations »). The template only has demo ones:
// an integration that kept them, or removed them without writing its own, is
// not usable in scenes or dashboards.
// -----------------------------------------------------------------------------

import { FEATURE_SECTIONS } from '../launch/texts.js';

export const MANIFEST = 'gladys-assistant-integration.json';

// Demo entries of the official template (integration-template-js).
const DEMO_KEYS = {
  scene_triggers: ['motion_detected'],
  scene_actions: ['identify_device'],
  widgets: ['demo_status'],
};

/**
 * What a manifest offers: for each section, its own entries (demo ones apart).
 * `missing`: sections without any entry of the integration's own.
 * Null when the text is not a manifest.
 */
export function manifestFeatures(text) {
  let manifest;
  try {
    manifest = JSON.parse(String(text ?? ''));
  } catch {
    return null;
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  const sections = {};
  for (const key of Object.keys(FEATURE_SECTIONS)) {
    const list = Array.isArray(manifest[key]) ? manifest[key] : [];
    const keys = list.map((entry) => (typeof entry?.key === 'string' ? entry.key : '')).filter(Boolean);
    const own = keys.filter((k) => !DEMO_KEYS[key].includes(k));
    sections[key] = { count: own.length, keys: own, demo: keys.length - own.length };
  }
  return {
    ...sections,
    missing: Object.keys(FEATURE_SECTIONS).filter((key) => sections[key].count === 0),
    demo: Object.values(sections).some((s) => s.demo > 0),
  };
}

/**
 * Features of `integ` on GitHub: the manifest of Claude's open pull request
 * when there is one (work in progress), else the default branch.
 * @param {import('../github.js').GitHub} gh
 */
export async function readFeatures(gh, integ) {
  const { owner, repoName } = integ;
  const base = integ.defaultBranch || 'main';
  const pulls = await gh.get(`/repos/${owner}/${repoName}/pulls?state=open&per_page=30`);
  const pr = (Array.isArray(pulls) ? pulls : []).find((p) => String(p.head?.ref ?? '').startsWith('claude/'));
  const ref = pr?.head?.ref ?? base;
  let text = await gh.readFile(owner, repoName, MANIFEST, ref);
  let where = pr ? 'pr' : 'main';
  if (text === null && pr) {
    text = await gh.readFile(owner, repoName, MANIFEST, base);
    where = 'main';
  }
  const features = manifestFeatures(text);
  if (!features) throw new Error(`${MANIFEST} absent ou illisible.`);
  return {
    ...features,
    where,
    pr: pr && where === 'pr' ? { number: pr.number, url: pr.html_url } : null,
    checkedAt: new Date().toISOString(),
  };
}
