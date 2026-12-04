// -----------------------------------------------------------------------------
// Reference repository ("dépôt de référence"): an existing repository whose
// CI and repository options are copied into the new one, instead of the
// template's CI and config/repo-settings.json.
//
// Read only, with the GitHub token of the app:
//   - options: merge buttons, auto-merge, branch deletion... (GET /repos),
//     secret scanning (needs the Administration permission to be visible);
//   - security: Dependabot alerts and fixes, private vulnerability reporting;
//   - Actions: default workflow token permissions;
//   - labels;
//   - CI: every .github/workflows/*.yml (except the ones the app writes), the
//     .github/scripts/* files they run, and
//     .github/dependabot.yml.
// What cannot be read (missing permission) falls back to config/repo-settings.json,
// and is listed in `notes`. Topics, release type and Claude settings always come
// from config/repo-settings.json (topics are specific to each integration).
// -----------------------------------------------------------------------------

import { msg } from '../i18n.js';

/** "owner/repo" (GitHub rules), or null. */
export const REFERENCE_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export function parseReferenceRepo(value) {
  const text = String(value ?? '')
    .trim()
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!text) return '';
  // Security rule: only a gladys-… repository (the app reaches no other one).
  return REFERENCE_REPO.test(text) && !/\/\.{1,2}$/.test(text) && /\/gladys-/i.test(text) ? text : null;
}

// Repository options copied as they are (when GitHub shows them).
const REPO_FIELDS = [
  'has_issues',
  'has_wiki',
  'has_projects',
  'has_discussions',
  'allow_squash_merge',
  'allow_merge_commit',
  'allow_rebase_merge',
  'allow_auto_merge',
  'delete_branch_on_merge',
  'allow_update_branch',
  'squash_merge_commit_title',
  'squash_merge_commit_message',
  'merge_commit_title',
  'merge_commit_message',
  'web_commit_signoff_required',
];
const SECRET_SCANNING = ['secret_scanning', 'secret_scanning_push_protection'];

// A script of the repository run by a workflow.
const SCRIPT_PATH = /\.github\/scripts\/[A-Za-z0-9._/-]+\.(?:mjs|cjs|js|sh|py)\b/g;

// Workflows written by the app itself: never taken from the reference.
export const APP_WORKFLOWS = ['.github/workflows/claude.yml', '.github/workflows/store-check.yml'];

/** Runs a read; returns null when GitHub refuses it (permission, plan...). */
async function tryRead(fn, notes, label) {
  try {
    return await fn();
  } catch (err) {
    notes.push(msg('{label} : non lisible ({error})', { label, error: err.message }));
    return null;
  }
}

/**
 * Reads the reference repository. Throws when the repository itself cannot be read.
 * @returns {Promise<{ fullName, repository, security, actions, labels, files, notes }>}
 */
export async function readReference(gh, fullName) {
  const [owner, name] = fullName.split('/');
  const path = `/repos/${owner}/${name}`;
  const { status, data: repo } = await gh.request('GET', path, { allow: [404] });
  if (status === 404) {
    throw new Error(msg('Dépôt de référence {repo} introuvable, ou pas accessible avec le jeton GitHub.', { repo: fullName }));
  }
  const notes = [];

  const repository = {};
  for (const key of REPO_FIELDS) {
    if (typeof repo[key] === 'boolean' || typeof repo[key] === 'string') repository[key] = repo[key];
  }
  if (!('allow_squash_merge' in repository)) {
    notes.push(msg('Options de fusion : non visibles (droit « Administration » en lecture nécessaire sur ce dépôt)'));
  }
  const scanning = repo.security_and_analysis;
  if (scanning && SECRET_SCANNING.some((k) => scanning[k]?.status)) {
    repository.security_and_analysis = Object.fromEntries(
      SECRET_SCANNING.filter((k) => scanning[k]?.status).map((k) => [k, { status: scanning[k].status }]),
    );
  }

  const security = {};
  const alerts = await tryRead(() => gh.request('GET', `${path}/vulnerability-alerts`, { allow: [404] }), notes, msg('Alertes Dependabot'));
  if (alerts) security.vulnerability_alerts = alerts.status !== 404;
  const fixes = await tryRead(() => gh.request('GET', `${path}/automated-security-fixes`, { allow: [404] }), notes, msg('Correctifs automatiques'));
  if (fixes) security.automated_security_fixes = fixes.status !== 404 && fixes.data?.enabled === true;
  const reporting = await tryRead(() => gh.get(`${path}/private-vulnerability-reporting`), notes, msg('Signalement privé'));
  if (reporting) security.private_vulnerability_reporting = reporting.enabled === true;

  const workflow = await tryRead(() => gh.get(`${path}/actions/permissions/workflow`), notes, msg('Permissions des Actions'));
  const actions = workflow?.default_workflow_permissions
    ? {
        default_workflow_permissions: workflow.default_workflow_permissions,
        can_approve_pull_request_reviews: workflow.can_approve_pull_request_reviews === true,
      }
    : null;

  const list = await tryRead(() => gh.get(`${path}/labels?per_page=100`), notes, msg('Étiquettes'));
  const labels = Array.isArray(list)
    ? list.map((l) => ({ name: l.name, color: l.color, description: l.description ?? '' }))
    : null;

  // CI: workflows + Dependabot configuration, from the default branch.
  const files = {};
  const branch = repo.default_branch;
  const query = branch ? `?ref=${encodeURIComponent(branch)}` : '';
  const dir = await gh.request('GET', `${path}/contents/.github/workflows${query}`, { allow: [404] });
  const entries = dir.status === 404 || !Array.isArray(dir.data) ? [] : dir.data;
  for (const entry of entries) {
    const file = `.github/workflows/${entry.name}`;
    if (entry.type !== 'file' || !/\.ya?ml$/.test(entry.name) || APP_WORKFLOWS.includes(file)) continue;
    const content = await gh.readFile(owner, name, file, branch);
    if (content !== null) files[file] = content;
  }
  if (!entries.length) notes.push(msg('Aucun workflow dans .github/workflows : la CI du modèle est gardée'));

  // Scripts the copied workflows run (node .github/scripts/x.mjs…): copied too,
  // or the workflow would call a file the new repository does not have.
  const scripts = new Set();
  for (const content of Object.values(files)) {
    for (const match of content.matchAll(SCRIPT_PATH)) scripts.add(match[0]);
  }
  for (const script of [...scripts].sort()) {
    const content = await gh.readFile(owner, name, script, branch);
    if (content !== null) files[script] = content;
    else notes.push(msg('{script} : utilisé par un workflow, mais absent du dépôt de référence', { script }));
  }
  const dependabot = await gh.readFile(owner, name, '.github/dependabot.yml', branch);
  if (dependabot !== null) files['.github/dependabot.yml'] = dependabot;

  return {
    fullName,
    repository,
    security,
    actions,
    labels,
    files,
    notes,
  };
}

/** config/repo-settings.json, with what the reference repository gave on top. */
export function mergeSettings(base, ref) {
  if (!ref) return base;
  return {
    ...base,
    repository: { ...base.repository, ...ref.repository },
    security: { ...base.security, ...ref.security },
    actions: ref.actions ?? base.actions,
    labels: ref.labels ?? base.labels,
  };
}
