// -----------------------------------------------------------------------------
// "Développement" tab of the follow screen, the live streams (SSE) of the
// follow screen and the entry point of the page (showFollow).
// -----------------------------------------------------------------------------

import { api, emptyState, errorBox, extLink, formatDate, h, keepFocus, loading, navId, notify, notifyError, setView } from '../ui.js';
import { fmtTime } from './shared.js';
import { serviceProblem } from './services.js';
import { follow, renderFollow } from './follow.js';

// --- "Développement" tab ---------------------------------------------------------------

let stream = null; // EventSource of the follow screen
let devStream = null; // EventSource of the "Développement" tab
let devWanted = null; // integration of the "Développement" tab shown (stream cut while the page is hidden)

// Live streams cut (server restarted, network lost): a notice until they are back.
// The browser reconnects by itself; a stream closed for good has an « Actualiser » button
// (an installed app has no reload button).
const lostStreams = new Set();
let lostNotice = null;
let lostClosed = false; // what the notice shown says

function showLost() {
  const closed = [...lostStreams].some((s) => s.readyState === EventSource.CLOSED);
  if (lostStreams.size && lostNotice?.isConnected && closed === lostClosed) return;
  lostNotice?.remove();
  lostNotice = null;
  if (!lostStreams.size) return;
  lostClosed = closed;
  lostNotice = closed
    ? notify('Connexion en direct perdue.', { tone: 'warn', sticky: true, action: { label: 'Actualiser', onclick: () => refreshFollow() } })
    : notify('Connexion en direct perdue, reconnexion…', { tone: 'warn', sticky: true });
}

function watchStream(source) {
  source.addEventListener('error', () => {
    lostStreams.add(source);
    showLost();
  });
  source.addEventListener('open', () => {
    lostStreams.delete(source);
    showLost();
  });
  return source;
}

function endStream(source) {
  source.close();
  lostStreams.delete(source);
  showLost();
}

export function closeDevStream({ keep = false } = {}) {
  if (!keep) devWanted = null;
  if (devStream) {
    endStream(devStream);
    devStream = null;
  }
}

export function closeStream() {
  if (stream) {
    endStream(stream);
    stream = null;
  }
  closeDevStream();
}

const QUICK_MESSAGES = [
  'Explique ce que tu fais',
  'Ajoute des tests',
  'Fais plus simple',
  'Arrête-toi là et ouvre la PR',
];

const RUN_LABELS = {
  queued: 'En attente',
  in_progress: 'En cours',
  completed: 'Terminée',
  requested: 'Demandée',
  waiting: 'En attente',
  none: 'Pas encore lancée',
};

const CONCLUSIONS = {
  failure: 'Échec',
  cancelled: 'Annulée',
  timed_out: 'Délai dépassé',
  action_required: 'Action requise',
  startup_failure: 'Échec au démarrage',
  skipped: 'Sautée',
  neutral: 'Neutre',
};

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

function runBadge(run) {
  if (!run) return h('span', { class: 'badge' }, 'Aucune');
  if (run.status !== 'completed') return h('span', { class: 'badge st st-running' }, RUN_LABELS[run.status] ?? run.status);
  const ok = run.conclusion === 'success';
  return h('span', { class: `badge st ${ok ? 'st-done' : 'st-error'}` }, ok ? 'Réussie' : (CONCLUSIONS[run.conclusion] ?? run.conclusion));
}

function card(title, ...children) {
  return h('section', { class: 'dev-card' }, h('h2', {}, title), ...children);
}

async function devAction(path, body, button) {
  if (button) button.disabled = true;
  try {
    const res = await api(`launches/${follow.integ.id}/dev/${path}`, { method: 'POST', body });
    if (res.simulated) notify('Mode simulation (DRY_RUN) : rien n’a été envoyé.', { tone: 'warn' });
    return res;
  } catch (err) {
    notifyError(err.message);
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

/** Message box: created once, so a draft survives the live refreshes. */
function composeCard() {
  if (follow.compose) return follow.compose;
  const text = h('textarea', { rows: 3, placeholder: 'Votre message à Claude (posté dans l’issue avec @claude)', 'aria-label': 'Message à Claude' });
  const send = h(
    'button',
    {
      class: 'button button-primary',
      type: 'button',
      onclick: async (e) => {
        if (!text.value.trim()) return;
        const res = await devAction('message', { text: text.value }, e.currentTarget);
        if (res && !res.simulated) {
          text.value = '';
          sent.textContent = 'Message posté. Claude démarre dans quelques secondes.';
        }
      },
    },
    'Envoyer',
  );
  const sent = h('p', { class: 'small muted' });
  follow.compose = card(
    'Écrire à Claude',
    h(
      'div',
      { class: 'quick' },
      QUICK_MESSAGES.map((m) =>
        h(
          'button',
          {
            class: 'button small',
            type: 'button',
            onclick: () => {
              text.value = m;
              text.focus();
            },
          },
          m,
        ),
      ),
    ),
    text,
    h('div', { class: 'form-actions' }, send),
    sent,
  );
  return follow.compose;
}

// What the automatic end of development did last, and why it waits (Réglages → « Fin du développement »).
const AUTOPILOT_TEXT = {
  'claude-working': 'Claude travaille : la pull request sera ouverte, puis fusionnée, quand il aura fini.',
  'claude-resumed': 'Claude s’était arrêté avant la fin : il a été relancé.',
  'claude-resume-sent': 'Claude a été relancé : en attente de sa nouvelle exécution.',
  'claude-stopped': 'Claude s’est arrêté sur une erreur, ou après 3 relances automatiques : il n’est plus relancé tout seul. Voyez son exécution, puis « Relancer Claude » (ou plus de tours dans Réglages). Rien n’est fusionné.',
  'claude-limit': 'Limite de l’abonnement Claude : relance automatique après la remise à zéro.',
  'pr-opened': 'Pull request de Claude ouverte, la CI va tourner.',
  'ci-requested': 'CI lancée sur la pull request de Claude.',
  'ci-running': 'CI en cours : la pull request sera fusionnée dès qu’elle sera verte.',
  'fix-asked': 'CI en échec : correction demandée à Claude.',
  'ci-failed': 'CI en échec, corrections déjà demandées à Claude : à vous de voir. Rien n’est fusionné.',
  merged: 'CI verte : pull request fusionnée, publication lancée.',
  publish: 'Pull request fusionnée : publication lancée.',
  'already-published': 'Publication déjà lancée pour cette pull request.',
  'wait-merge': 'En attente de votre fusion de la pull request (mode « publication dès la fusion »).',
  nothing: 'Rien à faire pour l’instant : pas encore de branche ni de pull request de Claude.',
  off: 'Fin du développement manuelle (Réglages).',
};

const REQUEST_NAMES = {
  scene_triggers: 'déclencheurs',
  scene_actions: 'actions de scène',
  widgets: 'widgets',
  translations: 'langues DE/ES',
};

/** « Demander à Claude » sent from « Mes intégrations »: where it stands (Développement tab). */
function featuresRequestLine(integ) {
  const request = integ?.featuresRequest;
  const queued = integ?.featuresQueued;
  if (!request && !queued) return '';
  if (queued) {
    return h('p', { class: 'alert alert-info small' }, h('strong', {}, 'Demande à Claude : '),
      `en file d’attente depuis ${formatDate(queued.at)} (une à la fois par abonnement Claude).`);
  }
  const published = integ.release?.at && integ.release.at > request.at;
  const what = (request.missing ?? []).map((k) => REQUEST_NAMES[k] ?? k).join(', ');
  const last = integ.featuresFinish?.last;
  const state = published
    ? `nouvelle version v${integ.release.version} publiée.`
    : last
      ? `${last.text ?? last.outcome}${integ.featuresFinish.follow ? ' Suivi automatique toutes les 10 minutes.' : ''} (vérifié à ${fmtTime(last.at)})`
      : integ.release
        ? 'en attente de Claude. « Terminer » dans « Mes intégrations » ouvre sa pull request, fusionne et publie.'
        : 'en attente de Claude.';
  return h('p', { class: `alert ${last?.outcome === 'error' || last?.outcome === 'claude-stopped' ? 'alert-warn' : 'alert-info'} small` },
    h('strong', {}, `Demande à Claude du ${formatDate(request.at)}${what ? ` (${what})` : ''} : `),
    state,
    request.url ? h('span', {}, ' ', extLink(request.url, 'voir le message')) : null);
}

function autopilotLine(last) {
  if (!last) return '';
  const text = last.outcome === 'error' ? `Erreur : ${last.message}` : AUTOPILOT_TEXT[last.outcome] ?? last.outcome;
  return h('p', { class: `alert ${last.outcome === 'error' ? 'alert-error' : 'alert-info'} small` },
    h('strong', {}, 'Fin automatique : '), text, h('span', { class: 'muted' }, ` (vérifié à ${fmtTime(last.at)}, toutes les 5 minutes)`));
}

export function renderDev() {
  follow.devEl ??= h('div', { class: 'dev' });
  const el = follow.devEl;
  const snap = follow.dev;
  if (!snap) {
    el.replaceChildren(follow.devError ? errorBox(follow.devError) : loading('Lecture de GitHub…'));
    return el;
  }
  if (snap.simulated) {
    el.replaceChildren(
      emptyState('flask', 'Rien à suivre en simulation', 'Aucun dépôt n’a été créé : il n’y a pas de développement réel. Faites un vrai lancement pour suivre Claude ici.'),
    );
    return el;
  }

  const alerts = snap.alerts.map((a) =>
    h(
      'div',
      { class: `alert ${a.kind === 'limit' || a.kind === 'max-turns' ? 'alert-warn' : 'alert-error'} dev-alert` },
      h('strong', {}, a.kind === 'limit' ? 'Limite d’abonnement' : a.kind === 'tests' ? 'Tests en échec' : a.kind === 'max-turns' ? 'Limite de tours atteinte' : 'Claude s’est arrêté'),
      ' ',
      a.message,
      ' ',
      a.url ? extLink(a.url, 'Voir l’exécution') : null,
      // An incident on Claude (or GitHub Actions) can be the cause: relaunching now may stop again.
      ...[serviceProblem('claude'), serviceProblem('github')].filter(Boolean).map((p) =>
        h('p', { class: 'small' }, h('strong', {}, `Incident ${p.name} en cours`), ` (${p.details || p.text}) : c’est peut-être la cause, attendez sa fin avant de relancer. `, extLink(p.url, 'Page d’état'))),
      snap.claudeEnabled && snap.issue
        ? h(
            'div',
            {},
            h(
              'button',
              {
                class: 'button button-primary small',
                type: 'button',
                title: a.kind === 'limit' ? 'À utiliser une fois la limite levée' : null,
                onclick: (e) => devAction('retry', {}, e.currentTarget),
              },
              'Relancer Claude',
            ),
          )
        : null,
    ),
  );

  const plan = snap.plan
    ? card(
        'Plan de Claude',
        h(
          'p',
          {},
          h('span', { class: `badge st ${snap.plan.state === 'finished' ? 'st-done' : snap.plan.state === 'error' ? 'st-error' : 'st-running'}` },
            snap.plan.state === 'finished' ? 'Terminé' : snap.plan.state === 'error' ? 'Erreur' : 'En cours'),
          snap.plan.total ? ` ${snap.plan.done} / ${snap.plan.total} fait` : '',
          ' · ',
          extLink(snap.plan.url, 'voir le commentaire'),
        ),
        snap.plan.total
          ? h('progress', { max: snap.plan.total, value: snap.plan.done, 'aria-label': 'Avancement du plan' })
          : null,
        h(
          'ul',
          { class: 'todo' },
          snap.plan.items.map((i) =>
            h('li', { class: i.done ? 'done' : '' }, h('input', { type: 'checkbox', checked: i.done, disabled: true }), ` ${i.text}`),
          ),
        ),
      )
    : card(
        'Plan de Claude',
        h(
          'p',
          { class: 'muted' },
          snap.claudeEnabled
            ? 'Pas encore de plan : Claude publie son commentaire de suivi dans l’issue au démarrage.'
            : 'Claude n’est pas activé pour cette intégration (pas de jeton Claude au lancement).',
        ),
      );

  const run = snap.claudeRun;
  const runCard = card(
    'Exécution de Claude',
    run
      ? [
          h('p', {}, runBadge(run), ` ${fmtDuration(run.durationMs)} · `, extLink(run.url, 'voir sur GitHub')),
          h(
            'ul',
            { class: 'checks' },
            run.steps.map((st) =>
              h(
                'li',
                { class: `check check-${st.conclusion === 'success' || st.conclusion === 'skipped' ? 'ok' : st.conclusion === 'failure' ? 'ko' : 'unknown'}` },
                h('span', { class: 'check-icon', 'aria-hidden': 'true' }, st.status !== 'completed' ? '…' : st.conclusion === 'failure' ? '✗' : '✓'),
                st.name,
              ),
            ),
          ),
        ]
      : h('p', { class: 'muted' }, 'Aucune exécution de claude.yml pour l’instant.'),
  );

  const pr = snap.pr;
  const ci = snap.ci;
  const ciLine = ci
    ? h(
        'p',
        {},
        'CI : ',
        ci.status === 'none'
          ? h('span', { class: 'badge' }, 'pas encore lancée')
          : ci.status === 'requested'
            ? h('span', { class: 'badge st st-running' }, 'demandée')
            : runBadge(ci),
        ci.url ? [' ', extLink(ci.url, 'détail')] : null,
      )
    : null;
  const prCard = card(
    'Pull request',
    pr
      ? [
          h('p', {}, h('strong', {}, `#${pr.number} `), pr.title, ' ', h('span', { class: `badge st ${pr.state === 'merged' ? 'st-done' : pr.state === 'open' ? 'st-running' : ''}` }, pr.state === 'merged' ? 'fusionnée' : pr.state === 'open' ? (pr.draft ? 'brouillon' : 'ouverte') : 'fermée')),
          ciLine,
          h('p', { class: 'links' }, extLink(pr.url, 'Ouvrir la PR'), extLink(pr.diffUrl, 'Voir le diff')),
        ]
      : [
          h('p', { class: 'muted' }, snap.branch ? 'Pas encore de pull request pour cette branche.' : 'Pas encore de branche de travail.'),
          ciLine,
          snap.branch
            ? h('button', { class: 'button small', type: 'button', onclick: (e) => devAction('pr', {}, e.currentTarget) }, 'Ouvrir la PR')
            : null,
        ],
  );

  const commitsCard = card(
    'Commits et fichiers',
    snap.branch ? h('p', { class: 'small' }, 'Branche ', h('code', {}, snap.branch)) : null,
    snap.commits.length
      ? h(
          'ul',
          { class: 'commits' },
          snap.commits.map((c) =>
            h('li', {}, extLink(c.url, h('code', {}, c.short)), ` ${c.message} `, h('span', { class: 'muted small' }, c.date ? formatDate(c.date) : '')),
          ),
        )
      : h('p', { class: 'muted' }, 'Aucun commit sur une branche de travail.'),
    snap.files.length
      ? [
          h('p', { class: 'small' }, `${snap.files.length} fichier${snap.files.length > 1 ? 's' : ''} · `, h('span', { class: 'plus' }, `+${snap.totals.additions}`), ' ', h('span', { class: 'minus' }, `−${snap.totals.deletions}`)),
          h(
            'ul',
            { class: 'files-list' },
            snap.files.map((f) =>
              h('li', {}, h('code', {}, f.filename), ' ', h('span', { class: 'plus' }, `+${f.additions}`), ' ', h('span', { class: 'minus' }, `−${f.deletions}`)),
            ),
          ),
        ]
      : null,
  );

  const activityCard = card(
    'Fil d’activité',
    snap.activity.length
      ? h(
          'ul',
          { class: 'activity' },
          snap.activity.map((a) =>
            h(
              'li',
              { class: `act act-${a.kind}` },
              h('span', { class: 'muted small' }, formatDate(a.t)),
              ' ',
              a.url ? extLink(a.url, a.text) : a.text,
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'Rien pour l’instant.'),
  );

  // The message box is moved, not rebuilt: a message being typed keeps its focus and caret.
  keepFocus(() => el.replaceChildren(
    ...alerts,
    autopilotLine(follow.integ?.autopilot?.last),
    featuresRequestLine(follow.integ),
    ...(follow.devError ? [h('p', { class: 'alert alert-warn' }, `GitHub n’a pas répondu : ${follow.devError}`)] : []),
    h(
      'div',
      { class: 'dev-grid' },
      h('div', { class: 'dev-col' }, plan, runCard, snap.claudeEnabled && snap.issue ? composeCard() : null),
      h('div', { class: 'dev-col' }, prCard, commitsCard, activityCard),
    ),
    h('p', { class: 'muted small', id: 'dev-stamp' }, `Mis à jour à ${fmtTime(snap.updatedAt)} · GitHub est relu toutes les 20 s, seulement quand cette page est ouverte et visible.`),
  ));
  return el;
}

export function openDevStream(id) {
  devWanted = id;
  // Hidden page (another tab, minimized window): GitHub is not read for nobody.
  if (devStream || document.hidden) return;
  devStream = watchStream(new EventSource(`api/launches/${encodeURIComponent(id)}/dev/events`));
  devStream.addEventListener('dev', (e) => {
    follow.dev = JSON.parse(e.data);
    follow.devError = null;
    if (follow.tab === 'dev') renderDev();
  });
  devStream.addEventListener('dev-ping', (e) => {
    const { updatedAt } = JSON.parse(e.data);
    if (follow.dev) follow.dev.updatedAt = updatedAt;
    // GitHub answered again (nothing new): the « n’a pas répondu » warning goes.
    if (follow.devError) {
      follow.devError = null;
      if (follow.tab === 'dev') renderDev();
    }
    const stamp = document.getElementById('dev-stamp');
    if (stamp) stamp.firstChild.textContent = `Mis à jour à ${fmtTime(updatedAt)} · GitHub est relu toutes les 20 s, seulement quand cette page est ouverte et visible.`;
  });
  devStream.addEventListener('dev-error', (e) => {
    follow.devError = JSON.parse(e.data).message;
    if (follow.tab === 'dev') renderDev();
  });
}

// The server reads GitHub every 20 s only while a stream is open: cut while the
// page is hidden, opened again (with a fresh read) when it is shown.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) closeDevStream({ keep: true });
  else if (devWanted && follow.tab === 'dev' && follow.integ?.id === devWanted) openDevStream(devWanted);
});

/** « Actualiser » of the follow page: read again, the live streams opened again. */
export function refreshFollow() {
  if (!follow.integ) return location.reload();
  closeStream();
  return showFollow(follow.integ.id, follow.tab);
}

export async function showFollow(id, tab) {
  const nav = navId();
  closeStream();
  if (follow.integ?.id !== id) {
    follow.open = new Set();
    follow.live = {};
    follow.integ = null;
    follow.dev = null;
    follow.devError = null;
    follow.devEl = null;
    follow.compose = null;
    setView(loading());
  }
  follow.tab = tab === 'dev' ? 'dev' : 'lancement';
  let integ;
  try {
    integ = await api(`launches/${encodeURIComponent(id)}`);
  } catch (err) {
    if (nav === navId()) setView(errorBox(err.message), h('a', { class: 'button', href: '#/mes-integrations' }, 'Mes intégrations'));
    return;
  }
  // Another page opened meanwhile: nothing drawn, no stream opened.
  if (nav !== navId()) return;
  follow.integ = integ;
  renderFollow();

  if (stream) return;
  stream = watchStream(new EventSource(`api/launches/${encodeURIComponent(id)}/events`));
  stream.addEventListener('launch', (e) => {
    follow.integ = JSON.parse(e.data);
    for (const step of follow.integ.stepList) if (step.status !== 'running') delete follow.live[step.id];
    renderFollow();
  });
  stream.addEventListener('log', (e) => {
    const entry = JSON.parse(e.data);
    (follow.live[entry.step] ??= []).push(entry);
    const pre = document.querySelector(`pre[data-log="${CSS.escape(entry.step)}"]`);
    if (pre) {
      pre.append(
        h('span', { class: `log-${entry.level}` }, `${new Date(entry.t).toLocaleTimeString('fr-FR')}  ${entry.message}\n`),
      );
    } else {
      renderFollow();
    }
  });
}
