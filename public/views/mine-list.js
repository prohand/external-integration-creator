// -----------------------------------------------------------------------------
// « Mes intégrations »: filters, cells and rows of the list, the
// « Demander à Claude » (features) actions, « Jeton Claude » and « Brancher Claude ».
// -----------------------------------------------------------------------------

import { api, ask, emptyState, extLink, formatDate, h, notify, notifyError } from '../ui.js';
import { authDisabled } from '../auth.js';
import { normalize, phaseBadge, state } from './shared.js';
import { loadMineFeatures, showMine, updateTodo } from './mine.js';

// « Mes intégrations »: filters kept while moving between pages.
// scope 'own': my repositories by default, the ones in collaboration one choice away.
export const mine = { search: '', phase: '', scope: 'own', list: [], features: {}, featuresError: null, todo: {}, branches: {}, branchSel: new Set() };

/** What the previous user read and typed (logout, another login); the state, type and scope filters stay. */
export function resetMine() {
  Object.assign(mine, {
    search: '', list: [], features: {}, featuresError: null, featuresProgress: null, featuresUnread: null,
    todo: {}, branches: {}, branchesProgress: null, branchSel: new Set(), deleteJob: null, owner: null, page: 0,
  });
}

const PHASES = {
  running: 'Lancement ou publication en cours',
  dev: 'En développement',
  published: 'Publiées',
  error: 'En erreur',
  simulation: 'Simulations',
};

/** Phase of an integration, for the filters and the counters (same logic as phaseBadge). */
function phaseOf(integ) {
  if (integ.simulate) return 'simulation';
  const launch = integ.status;
  const publish = integ.publish?.status;
  if (launch === 'running' || publish === 'running') return 'running';
  if (launch === 'error' || publish === 'error') return 'error';
  if (!['done', 'warning'].includes(launch)) return 'running';
  return integ.release ? 'published' : 'dev';
}

const FEATURE_LABELS = {
  scene_triggers: ['Déclencheurs', 'déclencheurs de scène'],
  scene_actions: ['Actions', 'actions de scène'],
  widgets: ['Widgets', 'widgets'],
  translations: ['Langues DE/ES', 'traductions allemand et espagnol'],
};

/** Launched here and not published yet: first development (Claude still works in the repository). */
export function firstDevelopment(integ) {
  return !integ.release && !integ.imported;
}

/**
 * Something missing that a request to Claude should add: published, or imported (not
 * developed from here). Launched here and not published yet: Claude is still on its first
 * development, whose checklist already asks for them: not « à compléter ».
 */
export function toComplete(integ) {
  return Boolean(mine.features[integ.id]?.missing?.length && (integ.release || integ.imported));
}

/** An integration Claude can complete: real repository, Claude on, something missing. */
export function canAskFeatures(integ) {
  const f = mine.features[integ.id];
  return Boolean(!integ.simulate && integ.claude && integ.issueNumber && f && !f.error && toComplete(integ) && !f.queued);
}

/**
 * Claude stopped on an error, or after 3 automatic resumes: nothing moves until
 * someone looks. Known from the last pass of the automatic end (no GitHub call):
 * the first development, or a « Demander à Claude » request still pending.
 */
export function claudeStopped(integ) {
  if (integ.simulate) return false;
  const pending = integ.featuresRequest && (!integ.release?.at || integ.release.at < integ.featuresRequest.at);
  const last = pending ? integ.featuresFinish?.last : !integ.release ? integ.autopilot?.last : null;
  return last?.outcome === 'claude-stopped';
}

/** « Relancer Claude » after a stop: a message on the tracking issue, asking it to go on. */
export async function retryClaude(integ, button) {
  if (!(await ask(`Relancer Claude sur « ${integ.displayName} » ? Il reprend là où il s’est arrêté (un message dans l’issue de suivi).`, { ok: 'Relancer' }))) return;
  if (button) button.disabled = true;
  try {
    const done = await api(`launches/${integ.id}/dev/retry`, { method: 'POST' });
    notify(done.simulated ? 'Mode simulation : rien n’a été envoyé.' : 'Claude relancé : il reprend son travail.', { title: integ.displayName, tone: done.simulated ? 'warn' : 'ok' });
    if (!done.simulated) {
      mine.list = await api('launches');
      renderMineList();
    }
  } catch (err) {
    notifyError(err.message);
    if (button) button.disabled = false;
  }
}

/** A repository where Claude can be plugged in, or get my token: real, not deleted. */
export function claudeTarget(integ) {
  return Boolean(!integ.simulate && integ.repoCreated && !mine.features[integ.id]?.gone);
}

const CLAUDE_REPO_ACTIONS = {
  connect: {
    path: 'features/claude-connect',
    title: 'Brancher Claude',
    ok: 'Brancher Claude',
    question: (what, token) =>
      `Brancher Claude sur ${what} ?\n\nAjoute .github/workflows/claude.yml, autorise les Actions à ouvrir des pull requests, ` +
      `enregistre ${token} comme secret CLAUDE_CODE_OAUTH_TOKEN et crée l’issue de suivi. Rien ne démarre : « Demander à Claude » ensuite.`,
  },
  secret: {
    path: 'features/claude-secret',
    title: 'Jeton Claude',
    ok: 'Enregistrer',
    question: (what, token) =>
      `Enregistrer ${token} comme secret CLAUDE_CODE_OAUTH_TOKEN de ${what} ?\n\nLe secret actuel est remplacé : Claude y travaillera sur cet abonnement.`,
  },
};
const RESULT_MARKS = { updated: '✓', warning: '!', skipped: '–', error: '✗' };
const CLAUDE_REPO_PACK = 100; // integrations per call (the server takes 100 at most)

/**
 * « Brancher Claude » (kind 'connect': claude.yml, secret, tracking issue) or « Jeton Claude »
 * (kind 'secret': my token as the secret of repositories that have claude.yml), on `list`.
 */
export async function claudeRepos(kind, list, button) {
  const action = CLAUDE_REPO_ACTIONS[kind];
  if (!list.length) return;
  const s = state.status ?? {};
  if (!s.claudeTokenSet) {
    notifyError(`Aucun jeton Claude réglé : ${authDisabled() ? 'Réglages' : 'Mon compte'} d’abord.`);
    return;
  }
  const token = s.claudeTokenSource === 'personal' ? 'votre jeton Claude (votre abonnement)' : 'le jeton Claude commun';
  const what = list.length === 1 ? `« ${list[0].displayName} »` : `${list.length} intégrations`;
  if (!(await ask(action.question(what, token), { ok: action.ok }))) return;
  const label = button?.textContent;
  if (button) button.disabled = true;
  const results = [];
  let stopped = null;
  try {
    for (let n = 0; n < list.length && !stopped; n += CLAUDE_REPO_PACK) {
      if (button && list.length > 1) button.textContent = `En cours… ${n}/${list.length}`;
      const done = await api(action.path, { method: 'POST', body: { ids: list.slice(n, n + CLAUDE_REPO_PACK).map((i) => i.id) } });
      if (done.simulated) {
        notify('Mode simulation : rien n’a été modifié sur GitHub.', { tone: 'warn' });
        return;
      }
      results.push(...done.results);
      stopped = done.stopped;
    }
  } catch (err) {
    notifyError(err.message);
  } finally {
    if (button?.isConnected) {
      button.disabled = false;
      button.textContent = label;
    }
  }
  if (!results.length) return;
  const bad = results.filter((r) => ['error', 'warning'].includes(r.status));
  const ok = results.filter((r) => r.status === 'updated').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const line = (r) => `${RESULT_MARKS[r.status] ?? '•'} ${r.displayName} : ${r.message}`;
  // A long list: the counts, and only what went wrong.
  const text = results.length <= 8
    ? results.map(line).join('\n')
    : [`${ok} fait${ok > 1 ? 's' : ''}${skipped ? `, ${skipped} sauté${skipped > 1 ? 's' : ''}` : ''}${bad.length ? `, ${bad.length} à regarder` : ''}.`, ...bad.slice(0, 8).map(line)].join('\n');
  notify(text, { title: action.title, tone: bad.length || stopped ? 'warn' : 'ok', sticky: bad.length > 0 });
  // claude, issue and subscription changed: the list again, then what each repository has.
  mine.list = await api('launches').catch(() => mine.list);
  renderMineList();
  if (kind === 'connect') await loadMineFeatures();
}

/** Published, Claude asked, new version not out yet: « Terminer » (pull request, merge, publication). */
// What the last pass saw: Claude still at work, or stopped (« Relancer Claude »): not finished.
const NOT_FINISHED = ['claude-working', 'claude-resumed', 'claude-resume-sent', 'claude-stopped', 'claude-limit', 'nothing'];
// Work to carry on: a pull request (CI, merge) or a branch without one.
const WORK_FOUND = ['pr-opened', 'pr-draft', 'ci-requested', 'ci-running', 'fix-asked', 'ci-failed', 'wait-merge'];

export function canFinish(integ) {
  const f = mine.features[integ.id];
  const last = integ.featuresFinish?.last?.outcome;
  // Already being published (merged, new version on its way): nothing left to finish.
  const publishing = integ.publish?.status === 'running' || ['merged', 'publish', 'publishing'].includes(last);
  // Claude has finished: his work is there (pull request or branch), and he is not at work or stopped.
  const ready = WORK_FOUND.includes(last) || (!last && ['pr', 'branch'].includes(f?.where));
  return Boolean(!integ.simulate && integ.release && f && !f.error && f.request?.pending && !publishing && !NOT_FINISHED.includes(last) && ready);
}

/** One « Terminer » step; returns the text of what was done (throws on error). */
async function finishOne(integ) {
  const done = await api(`launches/${integ.id}/features/finish`, { method: 'POST' });
  if (done.simulated) return 'mode simulation, rien n’a été fait';
  mine.features[integ.id] = { ...mine.features[integ.id], finish: done, follow: done.follow };
  return `${done.text}${done.follow ? ' Suivi automatique jusqu’à la publication (toutes les 10 minutes).' : ''}`;
}

/** « Terminer » for a whole batch (one forum message once they are all out): one line per integration. */
export async function finishMany(item) {
  if (!item.batch) return finishOne(item);
  const done = await api('features/finish', { method: 'POST', body: { ids: item.batch.map((i) => i.id) } });
  if (done.simulated) return 'mode simulation, rien n’a été fait';
  for (const r of done.results) mine.features[r.id] = { ...mine.features[r.id], finish: r, follow: r.follow };
  return `\n${done.results.map((r) => `   ${r.outcome === 'error' ? '✗' : '•'} ${r.displayName} : ${r.text}`).join('\n')}\nSuivi automatique jusqu’à la publication ; un seul message sur le forum pour le lot.`;
}

/** Runs `fn` on each integration, one by one; the button shows the progress. */
export async function runBatch(button, list, fn) {
  button.disabled = true;
  const lines = [];
  for (const [n, integ] of list.entries()) {
    button.textContent = `En cours… ${n + 1}/${list.length}`;
    try {
      lines.push(`✓ ${integ.displayName} : ${await fn(integ)}`);
    } catch (err) {
      lines.push(`✗ ${integ.displayName} : ${err.message}`);
    }
  }
  await loadMineFeatures({ force: true });
  const text = lines.join('\n');
  // A failure can be on a line of its own, or inside a batch (« ✓ Lot : » then « ✗ … »).
  notify(text, { tone: /^\s*✗/m.test(text) ? 'warn' : 'ok' });
}

/** The repository belongs to the target account (else: I am a collaborator). */
function isOwnRepo(integ) {
  return !mine.owner || String(integ.owner ?? '').toLowerCase() === mine.owner.toLowerCase();
}

export const TYPE_LABELS = { device: 'Appareil', calendar: 'Calendrier', ai: 'IA' };

/** 29/11/2026: the date alone, for the table (the time is in the tooltip of « Suivi »). */
function shortDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('fr-FR');
}

/** Manifest type (device when unknown). */
function typeOf(integ) {
  const t = mine.features[integ.id]?.type;
  return t && TYPE_LABELS[t] ? t : 'device';
}

export function mineMatches(integ, { ignorePhase = false } = {}) {
  if (!ignorePhase) {
    if (mine.phase === 'missing') {
      if (!toComplete(integ)) return false;
    } else if (mine.phase === 'pending') {
      if (!canFinish(integ)) return false;
    } else if (mine.phase === 'stopped') {
      if (!claudeStopped(integ)) return false;
    } else if (mine.phase && phaseOf(integ) !== mine.phase) {
      return false;
    }
  }
  if (mine.type && typeOf(integ) !== mine.type) return false;
  if (mine.scope === 'own' && !isOwnRepo(integ)) return false;
  if (mine.scope === 'shared' && isOwnRepo(integ)) return false;
  const q = normalize(mine.search.trim());
  if (!q) return true;
  return [integ.displayName, integ.repoName, integ.owner, integ.launchedBy?.username].some((v) => normalize(v ?? '').includes(q));
}

/** « Scènes et widgets » cell: own triggers, actions and widgets (read from the manifest). */
function featCell(integ) {
  if (integ.simulate || !integ.repoCreated) return h('span', { class: 'muted small' }, '—');
  const f = mine.features[integ.id];
  if (!f) {
    if (mine.featuresUnread?.has(integ.id)) return h('span', { class: 'muted small', title: 'Pas de réponse pour ce dépôt : « Actualiser » le relit.' }, 'non lu');
    return h('span', { class: 'muted small' }, mine.featuresError ? '?' : 'lecture…');
  }
  if (f.gone) return h('span', { class: 'feat feat-missing', title: f.error }, 'Dépôt supprimé');
  if (f.error && /^Limite (d'appels|secondaire)|injoignable/.test(f.error)) return h('span', { class: 'muted small', title: f.error }, 'GitHub indisponible');
  if (f.error) return h('span', { class: 'muted small', title: f.error }, 'Manifeste illisible');
  if (f.applies === false) {
    return h('span', { class: 'muted small', title: `Intégration de type « ${f.type} » : Gladys n’a ni déclencheurs, ni actions de scène, ni widgets pour ce type` }, 'Sans objet');
  }
  const keys = ['scene_triggers', 'scene_actions', 'widgets'];
  const lacking = keys.filter((k) => !(f[k]?.count > 0));
  const detail = keys.map((k) => `${FEATURE_LABELS[k][0]} : ${f[k]?.count ? f[k].keys.join(', ') : 'aucun'}`).join('\n');
  // Not a device integration (communication, weather…): optional, never « missing ».
  if (f.required === false && lacking.length === keys.length) {
    return h('span', { class: 'muted small', title: `Intégration de type « ${f.type} » : déclencheurs, actions de scène et widgets facultatifs` }, 'Facultatif');
  }
  if (lacking.length && f.required !== false) {
    const names = lacking.map((k) => FEATURE_LABELS[k][0].toLowerCase());
    const text = lacking.length === 3 ? 'Aucun décl., action ni widget' : `${names.join(', ')} manquant${lacking.length > 1 ? 's' : ''}`;
    return h('span', { class: 'feat feat-missing', title: detail }, text.charAt(0).toUpperCase() + text.slice(1));
  }
  const n = (k) => f[k].count;
  return h('span', { class: 'feat feat-ok', title: detail }, `${n('scene_triggers')} décl. · ${n('scene_actions')} act. · ${n('widgets')} widget${n('widgets') > 1 ? 's' : ''}`);
}

/** « Langues » cell: texts of the manifest without German or Spanish. */
function langCell(integ) {
  const f = mine.features[integ.id];
  if (!f || f.error) return h('span', { class: 'muted small' }, '—');
  const n = f.translations?.count ?? 0;
  return n
    ? h('span', { class: 'feat feat-missing', title: `Sans allemand ou espagnol : ${f.translations.paths.join(', ')}` }, `${n} texte${n > 1 ? 's' : ''} manquant${n > 1 ? 's' : ''}`)
    : h('span', { class: 'feat feat-ok', title: 'Tous les textes du manifeste en en, fr, de et es' }, h('span', { 'aria-hidden': 'true' }, '✓'), h('span', { class: 'visually-hidden' }, 'complètes'));
}

/** « Transport · pays » cell. */
function transportCell(integ) {
  const f = mine.features[integ.id];
  if (!f || f.error) return h('span', { class: 'muted small' }, '—');
  const transports = f.transports?.length ? f.transports.join(' + ') : '—';
  const countries = f.countries?.length ? f.countries.join(', ') : 'Tous pays';
  return h('span', { class: 'small', title: f.countries?.length ? 'countries du manifeste' : 'Pas de countries : visible dans tous les pays' }, `${transports} · ${countries}`);
}

/** Claude's work on the integration: pull request, request, queue, « Terminer » state. */
function claudeLine(integ) {
  const f = mine.features[integ.id];
  if (!f || f.error) return null;
  const parts = [
    f.where === 'pr' && f.pr ? extLink(f.pr.url, `PR #${f.pr.number} en cours`) : null,
    f.where === 'branch' && f.branch ? h('span', { title: 'Travail de Claude pas encore sur la branche principale : « Terminer » ouvre la pull request' }, `branche ${f.branch}`) : null,
    f.request ? (f.request.url ? extLink(f.request.url, `demandé à Claude le ${formatDate(f.request.at)}`) : `demandé à Claude le ${formatDate(f.request.at)}`) : null,
    f.queued ? h('span', { title: 'Une demande à la fois par abonnement Claude : envoyée quand Claude a fini la précédente' }, `en file d’attente depuis ${formatDate(f.queued.at)}`) : null,
    f.queueError ? h('span', { class: 'mine-error', title: formatDate(f.queueError.at) }, `demande non envoyée : ${f.queueError.message}`) : null,
    f.finish && f.request?.pending ? h('span', { title: `vérifié le ${formatDate(f.finish.at)}` }, `${f.finish.text}${f.follow ? ' (suivi automatique)' : ''}`) : null,
  ].filter(Boolean);
  if (!parts.length) return null;
  return h('div', { class: 'mine-claude muted small' }, parts.flatMap((p, i) => (i ? [' · ', p] : [p])));
}

/** Posts the @claude request; returns true when done. */
async function askFeatures(integ, button, { quiet = false } = {}) {
  if (button) button.disabled = true;
  try {
    const done = await api(`launches/${integ.id}/features/request`, { method: 'POST' });
    if (done.simulated) {
      if (!quiet) notify('Mode simulation : rien n’a été envoyé.', { tone: 'warn' });
      return false;
    }
    mine.features[integ.id] = { ...mine.features[integ.id], request: done.request };
    return true;
  } catch (err) {
    if (!quiet) notifyError(err.message);
    if (button) button.disabled = false;
    return false;
  }
}

function mineRow(integ) {
  const repoUrl = integ.links?.repo || (integ.repoCreated ? `https://github.com/${integ.owner}/${integ.repoName}` : null);
  // One strong button per row: « Terminer » when Claude's work waits, « Relancer Claude »
  // after a stop, else the first request.
  const finishable = canFinish(integ);
  const stopped = claudeStopped(integ);
  const retryButton = stopped
    ? h('button', { class: 'button small button-primary', type: 'button', onclick: (e) => retryClaude(integ, e.currentTarget) }, 'Relancer Claude')
    : null;
  const askButton = !stopped && canAskFeatures(integ)
    ? h(
        'button',
        {
          class: `button small${mine.features[integ.id].request || finishable ? '' : ' button-primary'}`,
          type: 'button',
          title: 'Met à jour CLAUDE.md et demande à Claude, dans l’issue de suivi, d’ajouter ce qui manque (et de vérifier transports et countries)',
          onclick: async (e) => {
            const missing = mine.features[integ.id].missing.map((k) => FEATURE_LABELS[k][1]).join(', ');
            const button = e.currentTarget;
            if (!(await ask(`Demander à Claude d’ajouter à « ${integ.displayName} » : ${missing} ?`, { ok: 'Demander à Claude' }))) return;
            if (await askFeatures(integ, button)) renderMineList();
          },
        },
        mine.features[integ.id].request ? 'Redemander à Claude' : 'Demander à Claude',
      )
    : null;
  // No claude.yml: « Brancher Claude » first (« Demander à Claude » needs it).
  const connectButton = !stopped && !integ.claude && claudeTarget(integ)
    ? h(
        'button',
        {
          class: `button small${toComplete(integ) && !finishable ? ' button-primary' : ''}`,
          type: 'button',
          title: 'Ajoute claude.yml au dépôt, autorise les Actions à ouvrir des pull requests, enregistre votre jeton Claude comme secret et crée l’issue de suivi : « Demander à Claude » marche ensuite',
          onclick: (e) => claudeRepos('connect', [integ], e.currentTarget),
        },
        'Brancher Claude',
      )
    : null;
  const tokenButton = integ.claude && claudeTarget(integ)
    ? h(
        'button',
        {
          class: 'button small button-ghost',
          type: 'button',
          title: 'Enregistre votre jeton Claude comme secret CLAUDE_CODE_OAUTH_TOKEN du dépôt (remplace l’actuel : jeton expiré, autre abonnement)',
          onclick: (e) => claudeRepos('secret', [integ], e.currentTarget),
        },
        'Jeton Claude',
      )
    : null;
  const finish = finishable
    ? h(
        'button',
        {
          class: 'button small button-primary',
          type: 'button',
          title: 'Ouvre la pull request de Claude, lance sa CI, la fusionne quand elle est verte, puis publie la nouvelle version (suivi automatique toutes les 2 minutes)',
          onclick: async (e) => {
            const button = e.currentTarget;
            button.disabled = true;
            try {
              notify(await finishOne(integ), { title: integ.displayName, tone: 'ok' });
              await loadMineFeatures({ force: true });
            } catch (err) {
              notifyError(err.message);
              button.disabled = false;
            }
          },
        },
        'Terminer',
      )
    : null;
  // Removed from the list only: nothing is done on GitHub (simulation, repository
  // deleted on GitHub, or a duplicate / a repository not to follow here).
  const gone = !integ.simulate && Boolean(mine.features[integ.id]?.gone);
  const forget = h(
    'button',
    {
      class: 'button small button-ghost',
      type: 'button',
      title: integ.simulate || gone ? null : 'Retire l’intégration de cette liste. Le dépôt reste sur GitHub, rien n’y est changé.',
      onclick: async () => {
        const question = integ.simulate
          ? `Oublier la simulation « ${integ.displayName} » ?`
          : gone
            ? `Le dépôt ${integ.owner}/${integ.repoName} n’existe plus sur GitHub. Retirer « ${integ.displayName} » de la liste ?`
            : `Retirer « ${integ.displayName} » de la liste ?\n\nLe dépôt ${integ.owner}/${integ.repoName} reste sur GitHub : rien n’y est changé. ` +
              'L’appli ne le suit plus (Claude, publication, issues et PR). Vous pourrez le reprendre avec « Importer » : il y sera décoché.';
        if (!(await ask(question, { ok: integ.simulate ? 'Oublier' : 'Retirer', danger: true }))) return;
        try {
          await api(`launches/${integ.id}`, { method: 'DELETE' });
          showMine();
        } catch (err) {
          notifyError(err.message);
        }
      },
    },
    integ.simulate ? 'Oublier' : 'Retirer',
  );
  const own = isOwnRepo(integ);
  const type = typeOf(integ);
  return h(
    'tr',
    { class: own ? 'mine-row' : 'mine-row is-shared' },
    h(
      'td',
      {},
      h(
        'div',
        { class: 'mine-cell-main' },
        h('span', { class: `mine-avatar phase-${phaseOf(integ)}`, 'aria-hidden': 'true', title: PHASES[phaseOf(integ)] }, (integ.displayName || '?').trim().charAt(0).toUpperCase()),
        h(
          'div',
          { class: 'mine-main' },
          h(
            'div',
            { class: 'mine-title' },
            h('a', { href: `#/suivi/${integ.id}`, class: 'mine-name' }, integ.displayName),
            mine.features[integ.id] && !mine.features[integ.id].error ? h('span', { class: `tag tag-${type}` }, TYPE_LABELS[type]) : null,
            own ? null : h('span', { class: 'tag tag-shared', title: `Dépôt de ${integ.owner} : vous y êtes collaborateur` }, `Collaborateur · ${integ.owner}`),
          ),
          h(
            'span',
            { class: 'muted small' },
            `${integ.owner}/${integ.repoName} · ${shortDate(integ.createdAt)}${integ.launchedBy && !integ.launchedBy.virtual ? ` · par ${integ.launchedBy.username}` : ''}`,
          ),
        ),
      ),
    ),
    h(
      'td',
      {},
      h(
        'div',
        { class: 'mine-state' },
        phaseBadge(integ),
        integ.simulate ? h('span', { class: 'badge badge-warn' }, 'Simulation') : null,
        stopped
          ? h('span', { class: 'badge st st-error', title: 'Claude s’est arrêté sur une erreur, ou après 3 relances automatiques : il n’avance plus tout seul. « Suivi » montre son exécution.' }, 'Claude arrêté')
          : null,
      ),
      claudeLine(integ),
    ),
    h('td', { 'data-label': 'Scènes et widgets' }, featCell(integ)),
    h('td', { 'data-label': 'Langues' }, langCell(integ)),
    h('td', { 'data-label': 'Transport · pays' }, transportCell(integ)),
    h(
      'td',
      { class: 'mine-actions-cell' },
      h(
        'div',
        { class: 'mine-actions' },
        finish,
        retryButton,
        askButton,
        connectButton,
        // Links kept together: below the button when the column is narrow.
        h('span', { class: 'mine-links' },
          h('a', { href: `#/suivi/${integ.id}` }, 'Suivi'),
          repoUrl && !integ.simulate ? h('a', { href: repoUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Dépôt ↗') : null,
          tokenButton,
          forget),
      ),
    ),
  );
}

const MINE_PAGE_SIZE = 25;

/**
 * Phones: the filter tabs scroll sideways. A fade on the right says « there is more »,
 * and the selected tab is brought into view.
 */
function hintUpdate(bar) {
  bar.classList.toggle('has-more', bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 2);
}

let hintBar = null; // the bar on the page: one resize listener for all the bars drawn
window.addEventListener('resize', () => hintBar?.isConnected && hintUpdate(hintBar), { passive: true });

function scrollHint(bar) {
  hintBar = bar;
  if (!bar.dataset.hint) {
    bar.dataset.hint = '1';
    bar.addEventListener('scroll', () => hintUpdate(bar), { passive: true });
  }
  const current = bar.querySelector('[aria-pressed="true"]');
  if (current && bar.scrollWidth > bar.clientWidth) {
    bar.scrollLeft = current.offsetLeft - (bar.clientWidth - current.offsetWidth) / 2;
  }
  hintUpdate(bar);
}

/** Filter tabs, table and pages: redrawn when filters or features change. */
export function renderMineList() {
  const host = document.getElementById('mine-list');
  if (!host) return;
  const list = mine.list;
  const base = list.filter((i) => mineMatches(i, { ignorePhase: true }));
  const count = (phase) => base.filter((i) => phaseOf(i) === phase).length;
  // Nothing to read (simulations only) or read failed: show a number, not an endless « … ».
  const featuresRead = Object.keys(mine.features).length > 0 || Boolean(mine.featuresError)
    || !list.some((i) => !i.simulate && i.repoCreated);
  const tabs = [
    { key: '', label: 'Toutes', n: base.length },
    // While the repositories are read: the number so far, with « … ».
    { key: 'missing', label: 'À compléter', n: featuresRead ? `${base.filter(toComplete).length}${mine.featuresProgress ? '…' : ''}` : '…' },
    { key: 'pending', label: 'Mise à jour à publier', n: base.filter(canFinish).length, optional: true },
    { key: 'stopped', label: 'Claude arrêté', n: base.filter(claudeStopped).length, optional: true },
    { key: 'running', label: 'En cours', n: count('running'), optional: true },
    { key: 'dev', label: 'En développement', n: count('dev') },
    { key: 'published', label: 'Publiées', n: count('published') },
    { key: 'error', label: 'En erreur', n: count('error') },
    { key: 'simulation', label: 'Simulations', n: count('simulation'), optional: true },
  ].filter((t) => !t.optional || t.n || mine.phase === t.key);
  const tabsHost = document.getElementById('mine-tabs');
  if (tabsHost) {
    tabsHost.replaceChildren(
      ...tabs.map((t) =>
        h(
          'button',
          {
            type: 'button',
            class: 'seg-item',
            'aria-pressed': String(mine.phase === t.key),
            onclick: () => {
              mine.phase = t.key;
              mine.page = 0;
              renderMineList();
            },
          },
          t.label,
          h('span', { class: `seg-count${t.key === 'error' && t.n ? ' is-error' : ''}` }, String(t.n)),
        ),
      ),
    );
    scrollHint(tabsHost);
  }
  const scopeSelect = document.getElementById('mine-scope');
  if (scopeSelect) {
    const own = list.filter(isOwnRepo).length;
    scopeSelect.options[0].textContent = `Dépôts : tous (${list.length})`;
    scopeSelect.options[1].textContent = `Dépôts : les miens (${own})`;
    scopeSelect.options[2].textContent = `Dépôts : en collaboration (${list.length - own})`;
  }
  const meta = document.getElementById('mine-meta');
  if (meta) {
    const shared = list.filter((i) => !isOwnRepo(i)).length;
    const reading = mine.featuresProgress;
    meta.textContent = `${list.length} intégration${list.length > 1 ? 's' : ''}${shared ? ` · ${list.length - shared} à ${mine.owner ?? 'vous'} · ${shared} en collaboration` : ''}` +
      (reading ? ` · lecture des dépôts sur GitHub : ${reading.done.toLocaleString('fr-FR')} / ${reading.total.toLocaleString('fr-FR')}` : '');
  }
  updateTodo();

  const shown = list.filter((i) => mineMatches(i));
  const pages = Math.max(1, Math.ceil(shown.length / MINE_PAGE_SIZE));
  mine.page = Math.min(mine.page ?? 0, pages - 1);
  const slice = shown.slice(mine.page * MINE_PAGE_SIZE, (mine.page + 1) * MINE_PAGE_SIZE);
  const go = (page) => () => {
    mine.page = page;
    renderMineList();
    host.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  if (!list.length) {
    host.replaceChildren(emptyState('inbox', 'Aucune intégration pour l’instant', 'Choisissez une idée libre dans le ', h('a', { href: '#/' }, 'tableau de bord'), ', ou importez vos dépôts existants.'));
    return;
  }
  host.replaceChildren(
    mine.featuresError ? h('div', { class: 'alert alert-warn' }, `Manifestes non lus : ${mine.featuresError}`) : '',
    shown.length
      ? h(
          'div',
          { class: 'mine-table-box' },
          h(
            'table',
            { class: 'mine-table' },
            h(
              'thead',
              {},
              h('tr', {}, ['Intégration', 'État', 'Scènes et widgets', 'Langues', 'Transport · pays', ''].map((label, i) => h('th', { scope: 'col', class: i === 5 ? 'mine-actions-cell' : null }, label || h('span', { class: 'visually-hidden' }, 'Actions')))),
            ),
            h('tbody', {}, slice.map(mineRow)),
          ),
          h(
            'div',
            { class: 'mine-pager' },
            h('span', { class: 'muted small' }, `${mine.page * MINE_PAGE_SIZE + 1}–${mine.page * MINE_PAGE_SIZE + slice.length} sur ${shown.length}`),
            pages > 1
              ? h(
                  'span',
                  { class: 'row' },
                  h('button', { class: 'button small', type: 'button', disabled: mine.page === 0, onclick: go(mine.page - 1) }, 'Précédent'),
                  h('span', { class: 'muted small' }, `Page ${mine.page + 1} / ${pages}`),
                  h('button', { class: 'button small', type: 'button', disabled: mine.page >= pages - 1, onclick: go(mine.page + 1) }, 'Suivant'),
                )
              : null,
          ),
        )
      : emptyState('inbox', 'Aucune intégration ne correspond à ces filtres'),
  );
}
