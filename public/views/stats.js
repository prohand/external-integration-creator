// -----------------------------------------------------------------------------
// « Statistiques » page: what the app knows of its integrations, in numbers.
// -----------------------------------------------------------------------------

import { api, emptyState, errorBox, h, icon, loading, navId, pageHead, setView, statTiles } from '../ui.js';
import { closeStream } from './dev.js';

const num = (n) => Number(n).toLocaleString('fr-FR');

/** « 6 h », « 1,5 jour », « 12 jours ». */
export function duration(hours) {
  if (hours === null || hours === undefined) return '—';
  if (hours < 48) return `${num(Math.round(hours * 10) / 10)} h`;
  const days = Math.round((hours / 24) * 10) / 10;
  return `${num(days)} jours`;
}

const MONTH = new Intl.DateTimeFormat('fr-FR', { month: 'short' });
const MONTH_LONG = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric' });
const dateOf = (month) => new Date(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 1);

const SERIES = [
  { key: 'launched', label: 'Lancées', one: 'lancée' },
  { key: 'published', label: 'Publiées', one: 'publiée' },
];

/** Launches and publications of the last 12 months: two bars a month, a legend, the table under it. */
function monthsChart(months) {
  const max = Math.max(1, ...months.flatMap((m) => [m.launched, m.published]));
  // A round top for the scale: 4 lines at most.
  const step = Math.max(1, Math.ceil(max / 4));
  const top = step * Math.ceil(max / step);
  const tip = h('div', { class: 'chart-tip', role: 'status', hidden: true });
  const show = (m) => () => {
    tip.replaceChildren(
      h('strong', {}, MONTH_LONG.format(dateOf(m.month))),
      ...SERIES.map((s, n) => h('span', { class: 'chart-tip-line' }, h('span', { class: `chart-key series-${n + 1}`, 'aria-hidden': 'true' }), `${s.label} : ${num(m[s.key])}`)),
    );
    tip.hidden = false;
  };
  const bar = (m, s, n) => {
    const el = h('span', { class: `chart-bar series-${n + 1}${m[s.key] ? '' : ' is-zero'}` });
    el.style.setProperty('--v', String((m[s.key] / top) * 100)); // CSSOM: allowed by the CSP
    return el;
  };
  const ticks = [];
  for (let v = top; v >= 0; v -= step) ticks.push(v);
  return h('figure', { class: 'chart' },
    h('figcaption', { class: 'chart-legend' },
      SERIES.map((s, n) => h('span', { class: 'chart-legend-item' }, h('span', { class: `chart-key series-${n + 1}`, 'aria-hidden': 'true' }), s.label))),
    h('div', { class: 'chart-plot', onmouseleave: () => { tip.hidden = true; } },
      h('div', { class: 'chart-scale', 'aria-hidden': 'true' }, ticks.map((v) => h('span', {}, num(v)))),
      h('div', { class: 'chart-columns' },
        months.map((m) =>
          h('button', {
            class: 'chart-column',
            type: 'button',
            'aria-label': `${MONTH_LONG.format(dateOf(m.month))} : ${m.launched} ${m.launched > 1 ? 'lancées' : 'lancée'}, ${m.published} ${m.published > 1 ? 'publiées' : 'publiée'}`,
            onmouseenter: show(m),
            onfocus: show(m),
            onblur: () => { tip.hidden = true; },
          },
            h('span', { class: 'chart-bars' }, SERIES.map((s, n) => bar(m, s, n))),
            // Phones: 12 columns leave room for one letter.
            h('span', { class: 'chart-label', 'aria-hidden': 'true' },
              h('span', { class: 'chart-label-long' }, MONTH.format(dateOf(m.month)).replace('.', '')),
              h('span', { class: 'chart-label-short' }, MONTH.format(dateOf(m.month)).charAt(0).toUpperCase()))))),
    ),
    tip,
    h('details', { class: 'chart-table' },
      h('summary', {}, 'Voir les chiffres'),
      h('div', { class: 'table-wrap' },
        h('table', { class: 'table table-compact' },
          h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Mois'), SERIES.map((s) => h('th', { scope: 'col' }, s.label)))),
          h('tbody', {}, [...months].reverse().map((m) =>
            h('tr', {}, h('th', { scope: 'row' }, MONTH_LONG.format(dateOf(m.month))), SERIES.map((s) => h('td', {}, num(m[s.key]))))))))),
  );
}

export async function showStats() {
  const nav = navId();
  closeStream();
  let load;
  const refresh = h('button', { class: 'button', type: 'button', onclick: () => load() }, icon('refresh'), 'Actualiser');
  const head = () => pageHead({
    title: 'Statistiques',
    intro: 'Calculées avec ce que l’appli sait déjà de ses intégrations : aucun appel à GitHub. Les durées, la CI et les relances ne comptent que les intégrations lancées ici (pas les dépôts importés).',
    actions: [refresh],
  });
  load = async () => {
    setView(head(), loading());
    let s;
    try {
      s = await api('stats');
    } catch (err) {
      if (nav === navId()) setView(head(), errorBox(err.message));
      return;
    }
    if (nav !== navId()) return; // another page opened meanwhile
    const t = s.totals;
    if (!t.integrations) {
      setView(head(), emptyState('inbox', 'Pas encore de chiffres', 'Lancez ou importez une intégration : les statistiques se remplissent toutes seules.'));
      return;
    }
    const d = s.duration;
    setView(
      head(),
      statTiles([
        { label: 'Intégrations', value: num(t.integrations), hint: `${num(t.launched)} lancée${t.launched > 1 ? 's' : ''} ici · ${num(t.imported)} importée${t.imported > 1 ? 's' : ''}` },
        { label: 'Publiées', value: num(t.published), tone: t.published ? 'ok' : undefined },
        { label: 'En développement', value: num(t.developing), hint: t.stopped ? `dont ${num(t.stopped)} où Claude s’est arrêté` : null, tone: t.stopped ? 'warn' : undefined },
        { label: 'Mises à jour demandées', value: num(t.updates), hint: '« Demander à Claude »' },
      ]),
      h('section', { class: 'panel panel-wide' },
        h('h2', {}, 'Lancements et publications, 12 derniers mois'),
        monthsChart(s.months)),
      h('section', { class: 'panel panel-wide' },
        h('h2', {}, 'Du lancement à la publication'),
        d.count
          ? [statTiles([
              { label: 'Durée médiane', value: duration(d.medianHours), hint: `sur ${num(d.count)} intégration${d.count > 1 ? 's' : ''}` },
              { label: 'Durée moyenne', value: duration(d.meanHours) },
              { label: 'La plus rapide', value: duration(d.fastestHours) },
              { label: 'La plus lente', value: duration(d.slowestHours) },
            ]),
            d.approximate
              ? h('p', { class: 'muted small' }, `Pour ${num(d.approximate)} intégration${d.approximate > 1 ? 's' : ''} publiée${d.approximate > 1 ? 's' : ''} avant la version 0.35, la date de première publication n’était pas notée : c’est celle de la dernière version qui compte.`)
              : null]
          : h('p', { class: 'muted' }, 'Aucune intégration lancée ici n’est encore publiée.')),
      h('section', { class: 'panel panel-wide' },
        h('h2', {}, 'Claude et la CI'),
        statTiles([
          { label: 'CI verte du premier coup', value: s.ci.rate === null ? '—' : `${num(s.ci.rate)} %`, hint: s.ci.count ? `${num(s.ci.firstTry)} sur ${num(s.ci.count)} publiée${s.ci.count > 1 ? 's' : ''}` : 'aucune publication suivie', tone: s.ci.rate === null ? undefined : s.ci.rate >= 70 ? 'ok' : 'warn' },
          { label: 'Corrections demandées', value: num(s.ci.fixAsks), hint: 'après une CI en échec' },
          { label: 'Relances de Claude', value: num(s.claude.resumes), hint: s.claude.perIntegration === null ? null : `${num(s.claude.perIntegration)} par intégration en moyenne` },
          { label: 'Intégrations relancées', value: num(s.claude.resumed), hint: s.claude.integrations ? `sur ${num(s.claude.integrations)} suivie${s.claude.integrations > 1 ? 's' : ''}` : null },
        ]),
        h('p', { class: 'muted small' }, 'Comptées par la fin automatique du développement : une relance quand Claude s’arrête avant la fin (limite de tours ou d’abonnement), une correction quand la CI de sa pull request échoue.')),
      s.people.length > 1
        ? h('section', { class: 'panel panel-wide' },
            h('h2', {}, 'Par personne'),
            h('div', { class: 'table-wrap' },
              h('table', { class: 'table table-compact' },
                h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Personne'), h('th', { scope: 'col' }, 'Lancées'), h('th', { scope: 'col' }, 'Publiées'))),
                h('tbody', {}, s.people.map((p) => h('tr', {}, h('th', { scope: 'row' }, p.username), h('td', {}, num(p.launched)), h('td', {}, num(p.published))))))))
        : null,
    );
  };
  return load();
}
