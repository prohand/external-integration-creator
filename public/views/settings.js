// -----------------------------------------------------------------------------
// Settings page.
// -----------------------------------------------------------------------------

import { api, ask, errorBox, field, formatDate, h, loading, navId, notify, pageHead, setView, statTiles } from '../ui.js';
import { authDisabled, claudeGenerator, claudeTester, isAdmin } from '../auth.js';
import { forumAccount } from '../forum-account.js';
import { pushSection } from '../push.js';
import { renderChecks, state } from './shared.js';
import { hm, num, quotaRow, takeQuotaScroll } from './quota.js';
import { closeStream } from './dev.js';

// --- settings ------------------------------------------------------------------------------

function secretField(label, name, isSet, hint, values) {
  const input = h('input', {
    type: 'password',
    autocomplete: 'off',
    placeholder: isSet ? 'Réglé : laissez vide pour le garder' : 'Non réglé',
    oninput: (e) => {
      values[name] = e.target.value;
    },
  });
  const clear = h(
    'button',
    {
      class: 'button small',
      type: 'button',
      disabled: !isSet,
      onclick: () => {
        values[name] = null;
        input.value = '';
        input.placeholder = 'Sera effacé à l’enregistrement';
      },
    },
    'Effacer',
  );
  return field(h('span', {}, `${label} `, h('span', { class: `badge ${isSet ? 'st-done' : ''}` }, isSet ? 'réglé' : 'non réglé')), h('span', { class: 'row' }, input, clear), { hint });
}

/** Réglages → Claude: the saved turns, model and effort written into claude.yml of the repositories already launched. */
function applyClaudeBox() {
  const result = h('div');
  return h('div', { class: 'field' },
    h('span', { class: 'field-label' }, 'Dépôts déjà lancés'),
    h('span', { class: 'muted small' }, 'Les réglages ci-dessus ne valent que pour les prochains dépôts. Ce bouton les écrit aussi dans le claude.yml de chaque dépôt déjà lancé (un commit par dépôt), et autorise les Actions à ouvrir les pull requests de Claude là où c’était bloqué. Enregistrez d’abord.'),
    h('div', {}, h('button', {
      class: 'button small',
      type: 'button',
      onclick: async (e) => {
        const button = e.currentTarget;
        if (!(await ask('Mettre à jour le nombre de tours, le modèle et l’effort de Claude dans tous les dépôts déjà lancés, et autoriser les Actions à ouvrir ses pull requests ?'))) return;
        button.disabled = true;
        result.replaceChildren(loading('Mise à jour des dépôts…'));
        try {
          const r = await api('settings/claude/apply', { method: 'POST' });
          const labels = { updated: 'mis à jour', unchanged: 'déjà à jour', skipped: 'ignoré', error: 'erreur' };
          result.replaceChildren(
            r.results.length
              ? h('ul', { class: 'list' }, r.results.map((x) =>
                  h('li', {},
                    h('span', { class: 'list-main' }, h('strong', {}, x.repo), h('span', { class: 'muted small' }, ` ${x.message}`)),
                    h('span', { class: `badge ${x.status === 'updated' || x.status === 'unchanged' ? 'st-done' : x.status === 'error' ? 'st-error' : ''}` }, labels[x.status] ?? x.status))))
              : h('p', { class: 'muted small' }, 'Aucun dépôt lancé avec Claude.'),
          );
        } catch (err) {
          result.replaceChildren(errorBox(err.message));
        }
        button.disabled = false;
      },
    }, 'Appliquer aux dépôts déjà lancés')),
    result,
  );
}

/** "Tester le jeton GitHub": each right probed without changing anything. */
function tokenCheckBox() {
  const result = h('div');
  const run = async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    result.replaceChildren(loading('Test du jeton…'));
    try {
      const r = await api('github/check', { method: 'POST', body: { target: 'shared' } });
      result.replaceChildren(
        r.login
          ? h(
              'p',
              { class: 'small' },
              `Compte du jeton : ${r.login} · type : ${r.tokenType}`,
              r.expiresAt ? ` · expire le ${formatDate(r.expiresAt)}` : ' · sans date d’expiration',
            )
          : '',
        h('div', { class: `alert ${r.ok ? 'alert-ok' : 'alert-warn'}` }, r.message),
        r.permissions?.length
          ? renderChecks(
              r.permissions.map((p) => ({
                ok: p.status === 'ok' ? true : p.status === 'missing' ? false : null,
                label: `${p.label}${p.level ? ` (${p.level === 'write' ? 'lecture et écriture' : 'lecture'})` : ''}`,
                message: p.note ?? `sert à ${p.use}`,
              })),
            )
          : '',
      );
    } catch (err) {
      result.replaceChildren(errorBox(err.message));
    }
    button.disabled = false;
  };
  return h(
    'section',
    { class: 'panel panel-wide' },
    h('h2', {}, 'Tester le jeton GitHub commun'),
    h('p', { class: 'muted small' }, 'Chaque droit est essayé sur un de vos dépôts avec une requête invalide : rien n’est modifié.'),
    h('button', { class: 'button', type: 'button', onclick: run }, 'Tester le jeton GitHub commun'),
    result,
  );
}


/** « 30/11 01:19 » */
const shortDateTime = (iso) => new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', '');

/**
 * « Quotas GitHub »: the three quotas of the token, then who used the REST calls
 * (last hour, by source). count: taken from the 5 000 an hour; free: « nothing
 * changed » answers (304), not counted.
 */
function githubPanel(s) {
  const calls = s.githubCalls ?? [];
  const total = calls.reduce((t, c) => ({ count: t.count + c.count, free: t.free + c.free }), { count: 0, free: 0 });
  // Counted in memory: a restart (update) starts from zero. Said while it is less than an hour old.
  const recent = s.startedAt && Date.now() - new Date(s.startedAt).getTime() < 3600_000;
  const table = calls.length
    ? h('div', { class: 'table-wrap' },
        h('table', { class: 'table table-compact calls-table' },
          h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Origine'), h('th', { scope: 'col' }, 'Comptés'), h('th', { scope: 'col' }, 'Gratuits'))),
          h('tbody', {}, calls.map((c) => h('tr', {}, h('td', {}, c.source.charAt(0).toUpperCase() + c.source.slice(1)), h('td', {}, num(c.count)), h('td', { class: 'muted' }, c.free ? num(c.free) : '—')))),
          h('tfoot', {}, h('tr', {}, h('th', { scope: 'row' }, 'Total'), h('th', {}, num(total.count)), h('th', {}, num(total.free))))))
    : null;
  return h('section', { class: 'panel quota-panel', id: 'reglages-quotas' },
    h('h2', {}, 'Quotas GitHub'),
    h('p', { class: 'muted small' }, 'Votre jeton. Sous 500 appels restants, les boucles automatiques attendent la remise à zéro : vos clics passent d’abord.'),
    quotaRow('Appels REST (par heure)', s.githubQuota),
    quotaRow('Lectures groupées GraphQL (par heure)', s.githubQuotas?.graphql, 'Manifestes et branches de Mes intégrations, import.'),
    quotaRow('Recherche (par minute)', s.githubQuotas?.search, 'Suivi des issues et pull requests, Dependabot.'),
    h('details', { class: 'calls-details' },
      h('summary', {},
        h('strong', {}, 'Qui utilise les appels REST ? '),
        h('span', { class: 'muted small' }, calls.length ? `${num(total.count)} comptés · ${num(total.free)} gratuits, dernière heure` : 'aucun appel pour l’instant')),
      h('p', { class: 'muted small' },
        h('strong', {}, 'Comptés'), ' : pris sur les 5 000 appels par heure. ',
        h('strong', {}, 'Gratuits'), ' : GitHub a répondu « rien n’a changé » (code 304), ce n’est pas compté. ',
        'Les appels faits avant un redémarrage de l’appli, ou par d’autres outils avec le même jeton, sont déduits des « restants » mais ne sont pas dans ce tableau.',
        recent ? ` Compté depuis le redémarrage de l’appli à ${hm(s.startedAt)}.` : ''),
      table));
}

/** « expire dans 3 jours », for a tile. */
export function expiryLabel(view) {
  if (!view) return null;
  if (new Date(view.expiresAt).getTime() <= Date.now()) return 'expiré';
  return view.days < 1 ? 'expire aujourd’hui' : `expire dans ${view.days} jour${view.days > 1 ? 's' : ''}`;
}

/** « Sauvegardes »: the copies of state.json kept on the server, each with « Restaurer ». */
function backupsPanel() {
  const host = h('div', {}, loading());
  const size = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} Mo` : `${Math.max(1, Math.round(bytes / 1024))} Ko`);
  const draw = async () => {
    let data;
    try {
      data = await api('backups');
    } catch (err) {
      host.replaceChildren(errorBox(err.message));
      return;
    }
    const restore = (item) => async (e) => {
      const button = e.currentTarget;
      const sure = await ask(
        `Remplacer tout l’état de l’appli par la sauvegarde du ${formatDate(item.at)} ?\n` +
          'Intégrations, réglages, jetons et comptes reviennent à cette date : ce qui a été fait depuis dans l’appli est oublié (rien n’est changé sur GitHub).\n' +
          'L’état actuel est copié d’abord : il restera dans cette liste (« avant restauration »).',
        { ok: 'Restaurer', danger: true, title: 'Restaurer une sauvegarde' },
      );
      if (!sure) return;
      button.disabled = true;
      try {
        const done = await api('backups/restore', { method: 'POST', body: { name: item.name } });
        notify(`Sauvegarde restaurée : ${done.integrations} intégration${done.integrations > 1 ? 's' : ''}. L’état d’avant est gardé (${done.safety ?? 'aucune copie'}).`, { tone: 'ok', sticky: true });
        state.status = await api('status').catch(() => state.status);
        state.dashboard = null;
        showSettings();
      } catch (err) {
        notify(err.message, { tone: 'error' });
        button.disabled = false;
      }
    };
    host.replaceChildren(
      data.items.length
        ? h('ul', { class: 'list' }, data.items.map((item) =>
            h('li', {},
              h('span', { class: 'list-main' },
                h('strong', {}, formatDate(item.at)),
                h('span', { class: 'muted small' }, ` ${size(item.size)} · ${item.kind === 'safety' ? 'état d’avant une restauration' : 'sauvegarde quotidienne'}`)),
              h('button', { class: 'button small', type: 'button', onclick: restore(item) }, 'Restaurer'))))
        : h('p', { class: 'muted small' }, data.keep ? 'Aucune sauvegarde pour l’instant : la première est écrite au démarrage.' : 'Sauvegardes désactivées (BACKUP_KEEP=0).'),
    );
  };
  draw();
  return h('section', { class: 'panel panel-wide', id: 'reglages-sauvegardes' },
    h('h2', {}, 'Sauvegardes'),
    h('p', { class: 'muted small' },
      'Une copie de tout l’état de l’appli (state.json) par jour, sur le même disque. « Restaurer » remet l’appli à cette date. ',
      'Refusé pendant un lancement, une publication ou un lot. Appli qui ne démarre plus : « node src/cli.js restore <fichier> » (voir le README).'),
    host);
}

export async function showSettings() {
  const nav = navId();
  closeStream();
  setView(pageHead({ title: 'Réglages communs' }), loading());
  let settings;
  try {
    // The status too: its GitHub calls and quotas change all the time (read at login otherwise).
    [settings, state.status] = await Promise.all([api('settings'), api('status').catch(() => state.status)]);
  } catch (err) {
    if (nav === navId()) setView(pageHead({ title: 'Réglages communs' }), errorBox(err.message));
    return;
  }
  if (nav !== navId()) return; // another page opened meanwhile
  const s = state.status;
  const admin = isAdmin();
  const values = {};
  const text = (name, props = {}) =>
    h('input', {
      type: 'text',
      value: settings[name] ?? '',
      oninput: (e) => {
        values[name] = e.target.value;
      },
      ...props,
    });
  const choice = (name, options) =>
    h('select', {
      onchange: (e) => {
        values[name] = e.target.value;
      },
    }, options.map(([value, label]) => h('option', { value, selected: settings[name] === value }, label)));
  const message = h('div');

  // Save bar along the bottom of the screen: says whether something changed.
  const saveText = h('span', { class: 'save-bar-text muted small' }, 'Aucune modification');
  const saveButton = h('button', { class: 'button button-primary', type: 'submit', disabled: true }, 'Enregistrer');
  const saveBar = h('div', { class: 'save-bar' }, saveText, saveButton);
  const changed = () => {
    const n = Object.keys(values).length;
    saveText.textContent = n ? `${n} réglage${n > 1 ? 's' : ''} modifié${n > 1 ? 's' : ''} : pensez à enregistrer` : 'Aucune modification';
    saveBar.classList.toggle('is-dirty', n > 0);
    saveButton.disabled = !n;
  };

  const onSubmit = async (e) => {
    e.preventDefault();
    message.replaceChildren();
    saveButton.disabled = true;
    try {
      await api('settings', { method: 'PUT', body: values });
      state.status = await api('status');
      state.dashboard = null;
      notify('Réglages enregistrés.', { tone: 'ok' });
      showSettings();
    } catch (err) {
      message.replaceChildren(errorBox(err.message));
      saveButton.disabled = false;
    }
  };
  const sections = [
    ['reglages-jetons', 'Jetons communs'],
    ['reglages-depots', 'Nouveaux dépôts'],
    ['reglages-claude', 'Claude'],
    ['reglages-auto', 'Automatisation'],
    ['reglages-forum', 'Forum'],
    ['reglages-alertes', 'Alertes'],
    ...(admin ? [['reglages-sauvegardes', 'Sauvegardes']] : []),
  ];
  const alertResult = h('div');
  const testAlert = async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    alertResult.replaceChildren(loading('Envoi…'));
    try {
      await api('alerts/test', { method: 'POST' });
      alertResult.replaceChildren(h('div', { class: 'alert alert-ok' }, 'Alerte d’essai envoyée : vérifiez qu’elle est bien arrivée.'));
    } catch (err) {
      alertResult.replaceChildren(errorBox(err.message));
    }
    button.disabled = false;
  };
  const summary = h(
    'nav',
    { class: 'section-nav', 'aria-label': 'Sections des réglages' },
    sections.map(([id, label]) =>
      h('a', { href: `#/reglages`, onclick: (e) => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }, label)),
  );

  setView(
    pageHead({
      title: 'Réglages communs',
      intro: [
        'Valables pour toute l’appli et tous les comptes. Seuls les administrateurs les modifient.',
        authDisabled()
          ? null
          : [
              ' Vos réglages à vous (mot de passe, double authentification, jeton Claude, compte du forum) sont dans ',
              h('a', { href: '#/compte' }, 'Mon compte'),
              '.',
            ],
      ],
    }),
    statTiles([
      // The end of the token this person uses (theirs, else the common one), when GitHub said it.
      { label: 'Jeton GitHub commun', value: settings.githubTokenSet ? 'Réglé' : 'Non réglé', tone: s.tokens?.github?.soon ? 'warn' : settings.githubTokenSet ? 'ok' : undefined,
        hint: s.githubTokenSource === 'shared' ? expiryLabel(s.tokens?.github) : null },
      authDisabled()
        ? { label: 'Jeton Claude', value: settings.claudeTokenSet ? 'Réglé' : 'Non réglé', tone: s.tokens?.claude?.soon ? 'warn' : settings.claudeTokenSet ? 'ok' : undefined, hint: expiryLabel(s.tokens?.claude) }
        : null,
      { label: 'Mode simulation', value: s.dryRun ? 'Oui' : 'Non', tone: s.dryRun ? 'warn' : undefined, hint: s.dryRun ? 'DRY_RUN : rien n’est créé' : null },
      s.backup
        ? {
            label: 'Sauvegarde',
            value: !s.backup.keep ? 'Désactivée' : s.backup.error ? 'En échec' : s.backup.lastAt ? shortDateTime(s.backup.lastAt) : 'Pas encore faite',
            hint: !s.backup.keep ? 'BACKUP_KEEP=0' : s.backup.error ? s.backup.error : `${s.backup.keep} gardées`,
            tone: s.backup.error ? 'warn' : s.backup.keep && s.backup.lastAt ? 'ok' : undefined,
          }
        : null,
      { label: 'Cache des sources', value: `${s.cacheMinutes} min`, hint: 'tracker, store, forum' },
      { label: 'Version', value: s.version },
    ]),
    s.githubTokenSet || s.githubQuota || s.githubCalls?.length ? githubPanel(s) : null,
    summary,
    tokenCheckBox(),
    admin ? null : h('div', { class: 'alert alert-info' }, 'Lecture seule : seuls les administrateurs modifient les réglages et les jetons.'),
    h(
      'form',
      { class: 'launch-form settings-form', onsubmit: onSubmit, oninput: changed, onchange: changed, onclick: () => setTimeout(changed), inert: !admin },
      // Shared tokens apart: the settings below them count for every launch, whatever the token.
      h(
        'fieldset',
        { id: 'reglages-jetons' },
        h('legend', {}, 'Jetons communs'),
        h('p', { class: 'muted small' },
          authDisabled()
            ? 'Les jetons utilisés par l’appli.'
            : 'Le jeton GitHub commun sert aux personnes qui n’ont pas mis le leur dans « Mon compte ». Pour Claude, pas de jeton commun : chacun met le sien.'),
        h('h3', { class: 'settings-sub' }, 'GitHub'),
        secretField(
          'Jeton GitHub commun',
          'githubToken',
          settings.githubTokenSet,
          `github_pat_… (fine-grained) ou ghp_… (classique : nécessaire pour accepter les invitations et voir les dépôts en collaboration). Les droits sont listés dans le README. Jamais réaffiché.${settings.githubTokenHint ? ` Enregistré : ${settings.githubTokenHint}.` : ''}`,
          values,
        ),
        field('Compte ou organisation cible (commun)', text('owner', { placeholder: 'ex. mon-compte' }), {
          hint: 'Vide = le compte du jeton GitHub utilisé.',
        }),
        h('h3', { class: 'settings-sub' }, 'Claude (abonnement Pro, Max, Team ou Enterprise)'),
        // Accounts on: no Claude token shared between people (each one has their own, Mon compte).
        authDisabled()
          ? [
              secretField(
                'Jeton Claude',
                'claudeToken',
                settings.claudeTokenSet,
                `Le jeton de votre propre abonnement (« claude setup-token », la ligne qui commence par sk-ant-oat01-). Un abonnement Claude ne se partage pas entre plusieurs personnes. Jamais réaffiché.${settings.claudeTokenHint ? ` Enregistré : ${settings.claudeTokenHint}.` : ''}`,
                values,
              ),
              settings.claudeTokenBadFormat
                ? h('div', { class: 'alert alert-error' }, `Le jeton enregistré (${settings.claudeTokenHint}) n’a pas le format d’un jeton Claude (sk-ant-oat01-…) : remplacez-le.`)
                : null,
              admin && settings.claudeTokenSet ? claudeTester({ target: 'shared' }) : null,
              admin ? claudeGenerator({ target: 'shared', onDone: () => showSettings() }) : null,
            ]
          : h('p', { class: 'alert alert-info small' },
              'Pas de jeton Claude commun : les conditions d’Anthropic ne permettent pas de partager un abonnement entre plusieurs personnes. Chacun met le jeton de son propre abonnement dans ',
              h('a', { href: '#/compte' }, 'Mon compte → Claude'),
              '. Un dépôt qui a encore un ancien jeton commun : « Jeton Claude » dans Mes intégrations le remplace par le vôtre.'),
      ),
      h(
        'fieldset',
        { id: 'reglages-depots' },
        h('legend', {}, 'Nouveaux dépôts'),
        h('p', { class: 'muted small' }, 'Pour tous les lancements, quel que soit le jeton GitHub utilisé.'),
        field('Dépôt de référence (CI et options du dépôt)', text('referenceRepo', { placeholder: 'ex. mon-compte/gladys-mon-integration', spellcheck: 'false' }), {
          hint: 'Facultatif. Vide = CI du modèle et config/repo-settings.json. Sinon, chaque nouveau dépôt reprend de ce dépôt : workflows (.github/workflows), Dependabot, options de fusion, sécurité, permissions des Actions et étiquettes. Le jeton GitHub doit pouvoir le lire. Modifiable à chaque lancement.',
        }),
        field('Topics en plus', text('extraTopics', { placeholder: 'ex. domotique, zigbee' }), {
          hint: 'Ajoutés aux dépôts, en plus de gladys-assistant-integration.',
        }),
        field('Collaborateurs invités sur chaque nouveau dépôt', text('collaborators', { placeholder: 'ex. guim31, cicoub13', spellcheck: 'false' }), {
          hint: 'Comptes GitHub, séparés par des virgules. Chacun reçoit une invitation à accepter (par e-mail ou sur GitHub). Vide = personne.',
        }),
        field('Droit des collaborateurs', choice('collaboratorPermission', [
          ['pull', 'Lecture'],
          ['triage', 'Tri (issues et pull requests)'],
          ['push', 'Écriture (recommandé)'],
          ['maintain', 'Maintenance'],
          ['admin', 'Administration'],
        ]), {
          hint: 'Ne compte que pour un dépôt d’organisation : sur un compte personnel, GitHub donne toujours le droit d’écriture.',
        }),
        field('Suivi des nouveaux dépôts (Watch)', choice('watch', [
          ['custom', 'Issues et pull requests (proche de « Personnalisé »)'],
          ['all', 'Toute l’activité'],
          ['participating', 'Participation et @mentions seulement'],
          ['ignore', 'Ignorer'],
        ]), {
          hint: 'Ne s’applique qu’avec un jeton classique (ghp_…) : avec un jeton fine-grained (github_pat_…), GitHub ne permet pas de régler le suivi, il se fait à la main (rappel dans « Mes intégrations »). Le choix « Personnalisé » de GitHub n’existe pas dans son API ; « Issues et pull requests » s’en approche : dépôt en « participation seulement » et abonnement à chaque nouvelle issue et pull request (vérifié toutes les 30 minutes).',
        }),
      ),
      h(
        'fieldset',
        { id: 'reglages-claude' },
        h('legend', {}, 'Claude'),
        h('p', { class: 'muted small' }, 'Pour toutes les intégrations, quel que soit le jeton Claude utilisé (le vôtre ou le commun).'),
        field(
          'Nombre de tours maximum par exécution',
          h('input', {
            type: 'number',
            min: 1,
            max: 200,
            value: settings.claudeMaxTurns ?? '',
            placeholder: '100',
            oninput: (e) => {
              values.claudeMaxTurns = e.target.value;
            },
          }),
          { hint: 'Pour ménager les limites de l’abonnement.' },
        ),
        field('Modèle de Claude', choice('claudeModel', [
          ['', 'Par défaut de l’abonnement'],
          ['fable', 'Fable (le plus puissant)'],
          ['opus', 'Opus'],
          ['sonnet', 'Sonnet (bon équilibre)'],
          ['haiku', 'Haiku (le plus léger, économise l’abonnement)'],
        ]), {
          hint: 'Pour les dépôts lancés à partir de maintenant (inscrit dans leur workflow claude.yml). Un modèle que l’abonnement ne propose pas fait échouer Claude : « Tester le jeton Claude » utilise ce modèle et le signale.',
        }),
        field('Effort de Claude', choice('claudeEffort', [
          ['', 'Par défaut'],
          ['low', 'Faible (rapide, économe)'],
          ['medium', 'Moyen'],
          ['high', 'Élevé'],
          ['xhigh', 'Très élevé'],
          ['max', 'Maximum (lent, consomme beaucoup)'],
        ]), {
          hint: 'Plus l’effort est élevé, plus Claude réfléchit avant d’agir, et plus il consomme les limites de l’abonnement.',
        }),
        admin ? applyClaudeBox() : null,
      ),
      h('fieldset', { id: 'reglages-auto' }, h('legend', {}, 'Automatisation'),
        field('Fin du développement', choice('autoPublish', [
          ['merge', 'Tout automatique : fusion des pull requests à CI verte, puis publication'],
          ['publish', 'Publication automatique dès que vous fusionnez la pull request'],
          ['off', 'Manuelle (bouton « Publier »)'],
        ]), {
          hint: 'Vérifié toutes les 5 minutes. Tout automatique : quand Claude a fini, l’appli ouvre sa pull request et lance la CI ; si la CI échoue, elle demande à Claude de corriger (3 fois au plus) ; si elle est verte, elle fusionne, puis publie (contrôle du store, release, topic, store) et annonce la sortie. Les pull requests de Dependabot à CI verte sont aussi fusionnées.',
        }),
      ),
      h('fieldset', { id: 'reglages-forum' }, h('legend', {}, 'Forum Gladys'),
        field('Annonces sur le forum', choice('forumAnnounce', [
          ['auto', 'Automatiques'],
          ['manual', 'Manuelles (depuis « Mes intégrations »)'],
        ]), {
          hint: 'Automatiques : le message « Je prends : » (avec la liste) est posté avant les lancements, une fois les noms vérifiés ; le message « … sont sorties » est posté à la fin des publications (pour un lot : quand toutes ses intégrations sont publiées). Il faut que la personne qui lance ait connecté son compte du forum ; sinon, les messages attendent dans « Mes intégrations ».',
        }),
        field('Sujet des intégrations (lien)', text('forumTopic', { placeholder: s.forumTopicUrl, spellcheck: 'false' }), {
          hint: h('span', {},
            'Le sujet où sont listées les idées et où chacun écrit « Je prends … ». Il est lu pour savoir si une intégration est déjà prise, et l’appli y poste ses annonces. Vide = valeur par défaut. Actuel : ',
            h('a', { href: s.forumTopicUrl, target: '_blank', rel: 'noopener noreferrer' }, s.forumTopicUrl), '.'),
        }),
        // Accounts turned off (NO_PASSWORD): no « Mon compte », the forum account is here.
        authDisabled() ? forumAccount({ showTopic: false, onChange: async () => { state.status = await api('status'); } }) : null,
      ),
      h('fieldset', { id: 'reglages-alertes' }, h('legend', {}, 'Alertes'),
        h('p', { class: 'muted small' },
          'Un message est envoyé hors de l’appli quand quelque chose demande votre attention : Claude arrêté sur une erreur ou sur la limite de l’abonnement, CI encore en échec après 3 demandes de correction, publication en échec, quota GitHub presque épuisé, sauvegarde en échec, jeton GitHub ou Claude qui expire dans moins de 7 jours. La même alerte part une fois par jour au plus. Les mêmes alertes arrivent aussi en notification sur les appareils où elles sont activées (Mon compte → Notifications).'),
        secretField(
          'Adresse des alertes',
          'alertUrl',
          settings.alertUrlSet,
          `ntfy : l’adresse du sujet (ex. https://ntfy.sh/mon-sujet). Webhook : son adresse complète. Jamais réaffichée${settings.alertUrlHint ? ` (réglée : ${settings.alertUrlHint})` : ''}. Vide = pas d’alerte.`,
          values,
        ),
        field('Format', choice('alertFormat', [
          ['ntfy', 'ntfy'],
          ['json', 'Webhook JSON (Slack, Mattermost, Discord, autre)'],
        ]), {
          hint: 'Webhook JSON : une requête POST avec les champs title, message, link, et text / content (le message entier).',
        }),
        secretField(
          'Jeton des alertes',
          'alertToken',
          settings.alertTokenSet,
          'Facultatif : envoyé dans l’en-tête « Authorization: Bearer … » (sujet ntfy protégé, webhook avec jeton).',
          values,
        ),
        admin
          ? h('div', {},
              h('button', { class: 'button', type: 'button', disabled: !settings.alertUrlSet, onclick: testAlert }, 'Envoyer une alerte d’essai'),
              settings.alertUrlSet ? null : h('span', { class: 'muted small' }, ' Enregistrez d’abord l’adresse.'),
              alertResult)
          : null,
        // Accounts turned off (NO_PASSWORD): no « Mon compte », the notifications of this device are here.
        authDisabled() ? [h('h3', { class: 'settings-sub' }, 'Notifications sur cet appareil'), pushSection()] : null,
      ),
      message,
      saveBar,
    ),
    admin ? backupsPanel() : null,
  );
  // Opened from the panel of the menu (« Tout voir »): straight to the quotas.
  if (takeQuotaScroll()) document.getElementById('reglages-quotas')?.scrollIntoView({ block: 'start' });
}
