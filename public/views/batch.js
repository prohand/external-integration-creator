// -----------------------------------------------------------------------------
// Page of a batch (#/lot/…).
// -----------------------------------------------------------------------------

import { api, ask, errorBox, extLink, formatDate, h, icon, loading, navId, notifyError, pageHead, setView } from '../ui.js';
import { OVERALL_LABELS, phaseBadge, statusBadge } from './shared.js';
import { claudeStopped } from './mine-list.js';
import { closeStream } from './dev.js';

// --- my integrations ---------------------------------------------------------------------

/** Where the batch stands after its launches: development, publications, release message. */
function stageAlert(batch, progress) {
  if (batch.status === 'cancelled') return h('div', { class: 'alert alert-warn' }, 'Lot annulé avant son démarrage : rien n’a été créé sur GitHub.');
  if (batch.status === 'scheduled') return null; // said above the list, with its buttons
  if (batch.status !== 'done') return h('div', { class: 'alert alert-info' }, 'Lancements en cours…');
  if (batch.simulate) return h('div', { class: 'alert alert-ok' }, 'Simulation terminée : rien n’a été créé ni posté.');
  if (!progress?.total) return h('div', { class: 'alert alert-warn' }, 'Aucun lancement réussi dans ce lot.');
  const mine = h('a', { href: '#/mes-integrations' }, 'Mes intégrations');
  if (progress.releaseMessage === 'waiting') {
    return h('div', { class: 'alert alert-info' },
      h('strong', {}, `${progress.published} sur ${progress.total} publiée${progress.published > 1 ? 's' : ''}. `),
      `Reste : ${progress.left.join(', ')}. `,
      progress.stopped?.length
        ? [h('strong', {}, `Claude s’est arrêté sur ${progress.stopped.join(', ')}`), ' : à relancer depuis ', mine, '. ']
        : 'Claude y travaille. ',
      'Le message de sortie sur le forum attend tout le lot : un seul message quand la dernière sera publiée.');
  }
  if (progress.releaseMessage === 'posted') {
    return h('div', { class: 'alert alert-ok' },
      h('strong', {}, 'Tout le lot est publié. '),
      'Sorties annoncées sur le forum',
      progress.releaseUrl ? [' : ', extLink(progress.releaseUrl, 'voir le message')] : '',
      '.');
  }
  return h('div', { class: 'alert alert-ok' },
    h('strong', {}, 'Tout le lot est publié. '),
    'Le message de sortie sur le forum est prêt : il part tout seul en mode automatique, sinon depuis ', mine, '.');
}

let batchTimer = null; // the one reading planned of the batch page

/** A batch: its launches one after the other, then the forum message. */
export async function showBatch(id) {
  closeStream();
  clearTimeout(batchTimer); // left and opened again: one reading loop, not two
  const nav = navId();
  // Launches over: the page is no longer read by itself (publications go on) — « Actualiser ».
  let tick;
  const refresh = h('button', {
    class: 'button',
    type: 'button',
    title: 'Relit le lot (lancements, publications, message du forum)',
    onclick: () => { clearTimeout(batchTimer); tick(); },
  }, icon('refresh'), 'Actualiser');
  const head = pageHead({ back: { href: '#/mes-integrations', label: 'Mes intégrations' }, title: 'Lot de lancements', actions: [refresh] });
  // A reading failed (server restarting, network): the page stays, read again a bit later.
  const notice = h('p', { class: 'alert alert-warn small', role: 'status', hidden: true });
  setView(head, notice, loading());
  const labels = { waiting: 'En attente', gone: 'Oubliée', ...OVERALL_LABELS };
  const settled = (batch) => ['done', 'cancelled'].includes(batch.status);
  // A planned batch: « Lancer maintenant » or « Annuler » while it waits for its time.
  const act = (path, question, options) => async (e) => {
    const button = e.currentTarget;
    if (!(await ask(question, options))) return;
    button.disabled = true;
    try {
      await api(`batches/${encodeURIComponent(id)}/${path}`, { method: 'POST' });
    } catch (err) {
      notifyError(err.message);
    }
    clearTimeout(batchTimer);
    tick();
  };
  const plannedBox = (batch) =>
    h('div', { class: 'alert alert-info batch-planned' },
      h('p', {}, h('strong', {}, `Programmé pour le ${formatDate(batch.startAt)}. `),
        'Tout est vérifié, rien n’est encore créé sur GitHub. Les lancements démarreront tout seuls à cette heure, même si cette page est fermée.',
        batch.forum?.status === 'posted' ? ' Le message « Je prends : » est déjà sur le forum : en cas d’annulation, modifiez-le à la main.' : ''),
      h('div', { class: 'row' },
        h('button', { class: 'button button-primary small', type: 'button', onclick: act('start', 'Lancer ce lot tout de suite, sans attendre son heure ?', { ok: 'Lancer maintenant' }) }, 'Lancer maintenant'),
        h('button', { class: 'button small', type: 'button', onclick: act('cancel', 'Annuler ce lot ? Ses lancements sont oubliés : rien n’a été créé sur GitHub.', { ok: 'Annuler le lot', cancel: 'Garder', danger: true }) }, 'Annuler le lot')));
  const render = (batch) => {
    const finished = batch.launches.filter((l) => !['waiting', 'running'].includes(l.status)).length;
    const forum = batch.forum;
    const progress = batch.progress;
    const watchLeft = batch.status === 'done' && !batch.simulate ? batch.launches.filter((l) => l.watchPending).length : 0;
    setView(
      pageHead({
        back: { href: '#/mes-integrations', label: 'Mes intégrations' },
        title: `Lot de ${batch.launches.length} lancements${batch.simulate ? ' (simulation)' : ''}`,
        intro: `Créé le ${formatDate(batch.createdAt)}${batch.launchedBy && !batch.launchedBy.virtual ? ` par ${batch.launchedBy.username}` : ''}. Les lancements se font l’un après l’autre.`,
        actions: [refresh],
      }),
      batch.status === 'scheduled' ? plannedBox(batch) : null,
      h('div', { class: 'step-progress' },
        h('progress', { max: batch.launches.length, value: finished, 'aria-label': 'Lancements du lot' }),
        h('span', { class: 'muted small' }, `${finished} / ${batch.launches.length} lancements terminés`)),
      batch.status === 'done' && progress?.total
        ? h('div', { class: 'step-progress' },
            h('progress', { max: progress.total, value: progress.published, 'aria-label': 'Publications du lot' }),
            h('span', { class: 'muted small' }, `${progress.published} / ${progress.total} publiée${progress.published > 1 ? 's' : ''}`))
        : null,
      h('ul', { class: 'mine' }, batch.launches.map((l) =>
        h('li', { class: 'mine-item' },
          h('span', { class: 'mine-avatar', 'aria-hidden': 'true' }, (l.displayName || '?').trim().charAt(0).toUpperCase()),
          h('div', { class: 'mine-main' },
            l.status === 'gone' ? h('span', { class: 'mine-name' }, l.displayName) : h('a', { href: `#/suivi/${l.id}`, class: 'mine-name' }, l.displayName),
            h('span', { class: 'muted small' }, l.message ?? l.repo ?? '')),
          h('div', { class: 'mine-state' },
            ['waiting', 'gone'].includes(l.status) ? statusBadge(l.status, labels) : phaseBadge(l),
            claudeStopped(l) ? h('span', { class: 'badge st st-error', title: 'Claude s’est arrêté : « Relancer Claude » sur sa page de suivi ou dans Mes intégrations.' }, 'Claude arrêté') : null)))),
      forum?.status === 'posted'
        ? h('div', { class: 'alert alert-ok' }, `Message « Je prends : » posté sur le forum avant les lancements, pour ${forum.count} intégration${forum.count > 1 ? 's' : ''} : `, extLink(forum.url, `message n° ${forum.postNumber}`))
        : forum
          ? h('div', { class: `alert ${forum.status === 'error' ? 'alert-error' : 'alert-warn'}` }, forum.message, ' ', h('a', { href: '#/mes-integrations' }, 'Mes intégrations'))
          : null,
      stageAlert(batch, progress),
      watchLeft
        ? h('div', { class: 'alert alert-info' },
            `Alertes de sécurité à activer à la main (Watch → Custom → Security alerts) sur ${watchLeft} dépôt${watchLeft > 1 ? 's' : ''} du lot : la liste est dans `,
            h('a', { href: '#/mes-integrations' }, 'Mes intégrations'), '.')
        : null,
      notice,
    );
    return settled(batch) ? true : batch.status === 'scheduled' ? 'scheduled' : false;
  };
  tick = async () => {
    batchTimer = null;
    if (nav !== navId()) return; // another page opened
    let batch;
    refresh.disabled = true;
    try {
      batch = await api(`batches/${encodeURIComponent(id)}`);
    } catch (err) {
      refresh.disabled = false;
      if (nav !== navId()) return;
      // Server or network out of reach: tried again. A refusal (lot not found…): said, no more reading.
      if (err.status && err.status < 500 && err.status !== 429) {
        setView(head, errorBox(err.message));
        return;
      }
      notice.textContent = `Lecture du lot impossible (${err.status ? err.message : 'serveur injoignable'}) : nouvel essai dans quelques secondes…`;
      notice.hidden = false;
      batchTimer = setTimeout(tick, 5000);
      return;
    }
    refresh.disabled = false;
    if (nav !== navId()) return;
    notice.hidden = true;
    // Planned: read again every 30 seconds (it starts by itself); running: every 2 seconds.
    const state = render(batch);
    if (state !== true) batchTimer = setTimeout(tick, state === 'scheduled' ? 30_000 : 2000);
  };
  tick();
}
