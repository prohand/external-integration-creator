// -----------------------------------------------------------------------------
// Page of a batch (#/lot/…).
// -----------------------------------------------------------------------------

import { api, errorBox, extLink, formatDate, h, loading, pageHead, setView } from '../ui.js';
import { OVERALL_LABELS, phaseBadge, statusBadge } from './shared.js';
import { closeStream } from './dev.js';

// --- my integrations ---------------------------------------------------------------------

/** A batch: its launches one after the other, then the forum message. */
export async function showBatch(id) {
  closeStream();
  const head = pageHead({ back: { href: '#/mes-integrations', label: 'Mes intégrations' }, title: 'Lot de lancements' });
  setView(head, loading());
  const labels = { waiting: 'En attente', gone: 'Oubliée', ...OVERALL_LABELS };
  const render = (batch) => {
    const finished = batch.launches.filter((l) => !['waiting', 'running'].includes(l.status)).length;
    const forum = batch.forum;
    setView(
      pageHead({
        back: { href: '#/mes-integrations', label: 'Mes intégrations' },
        title: `Lot de ${batch.launches.length} lancements${batch.simulate ? ' (simulation)' : ''}`,
        intro: `Lancé le ${formatDate(batch.createdAt)}${batch.launchedBy && !batch.launchedBy.virtual ? ` par ${batch.launchedBy.username}` : ''}. Les lancements se font l’un après l’autre.`,
      }),
      h('div', { class: 'step-progress' },
        h('progress', { max: batch.launches.length, value: finished, 'aria-label': 'Avancement du lot' }),
        h('span', { class: 'muted small' }, `${finished} / ${batch.launches.length} lancements terminés`)),
      h('ul', { class: 'mine' }, batch.launches.map((l) =>
        h('li', { class: 'mine-item' },
          h('span', { class: 'mine-avatar', 'aria-hidden': 'true' }, (l.displayName || '?').trim().charAt(0).toUpperCase()),
          h('div', { class: 'mine-main' },
            l.status === 'gone' ? h('span', { class: 'mine-name' }, l.displayName) : h('a', { href: `#/suivi/${l.id}`, class: 'mine-name' }, l.displayName),
            h('span', { class: 'muted small' }, l.message ?? l.repo ?? '')),
          ['waiting', 'gone'].includes(l.status) ? statusBadge(l.status, labels) : phaseBadge(l)))),
      forum?.status === 'posted'
        ? h('div', { class: 'alert alert-ok' }, `Message « Je prends : » posté sur le forum avant les lancements, pour ${forum.count} intégration${forum.count > 1 ? 's' : ''} : `, extLink(forum.url, `message n° ${forum.postNumber}`))
        : forum
          ? h('div', { class: `alert ${forum.status === 'error' ? 'alert-error' : 'alert-warn'}` }, forum.message, ' ', h('a', { href: '#/mes-integrations' }, 'Mes intégrations'))
          : null,
      batch.status !== 'done'
        ? h('div', { class: 'alert alert-info' }, 'Lancements en cours…')
        : h('div', { class: 'alert alert-ok' }, batch.simulate
            ? 'Simulation terminée : rien n’a été créé ni posté.'
            : 'Lancements terminés : Claude développe maintenant chaque intégration (voir le badge de chacune), puis vient la publication.'),
      batch.status === 'done' && !batch.simulate
        ? h('div', { class: 'alert alert-info' },
            'Pensez à activer les alertes de sécurité (Watch → Custom → Security alerts) sur les nouveaux dépôts : la liste est dans ',
            h('a', { href: '#/mes-integrations' }, 'Mes intégrations'), '.')
        : null,
    );
    return batch.status === 'done';
  };
  const tick = async () => {
    if (!location.hash.startsWith(`#/lot/${id}`)) return;
    try {
      if (!render(await api(`batches/${encodeURIComponent(id)}`))) setTimeout(tick, 2000);
    } catch (err) {
      setView(head, errorBox(err.message));
    }
  };
  tick();
}
