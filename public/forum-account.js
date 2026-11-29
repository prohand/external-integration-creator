// -----------------------------------------------------------------------------
// Forum account (Discourse User API Key) of the person: copy/paste, no
// callback URL, nothing exposed on the Internet. Shown in « Mon compte »
// (or in « Réglages » when the accounts are turned off).
// -----------------------------------------------------------------------------

import { api, ask, errorBox, h, loading, notifyError } from './ui.js';

export function forumAccount({ onChange, showTopic = true } = {}) {
  const box = h('div', { class: 'forum-account' }, loading());

  const load = async () => {
    try {
      render(await api('forum/account'));
    } catch (err) {
      box.replaceChildren(errorBox(err.message));
    }
  };
  const changed = (account) => {
    render(account);
    onChange?.(account);
  };

  // Link to the community topic: the list of ideas, and the « Je prends » of everyone.
  const topicLink = (account) =>
    account.topicUrl && showTopic
      ? h('p', { class: 'small' },
          'Sujet des intégrations : ',
          h('a', { href: account.topicUrl, target: '_blank', rel: 'noopener noreferrer' }, account.topicUrl),
          h('span', { class: 'muted' }, ' — la liste des idées et les « Je prends » de chacun, lus pour savoir si une intégration est déjà prise.'))
      : '';

  function render(account) {
    if (account.connected) {
      box.replaceChildren(
        topicLink(account),
        h('p', { class: 'alert alert-ok' }, `Connecté en tant que ${account.username || '(inconnu)'} : vos messages « Je prends » sont postés à ce nom.`),
        h('button', {
          class: 'button small',
          type: 'button',
          onclick: async (e) => {
            if (!(await ask('Déconnecter votre compte du forum ? La clé sera révoquée sur le forum.', { ok: 'Déconnecter', danger: true }))) return;
            e.target.disabled = true;
            try {
              changed(await api('forum/disconnect', { method: 'POST' }));
            } catch (err) {
              notifyError(err.message);
              e.target.disabled = false;
            }
          },
        }, 'Déconnecter'),
      );
      return;
    }
    const error = h('div');
    const link = h('p');
    // Step 2 is always shown (so « 1. » is not alone), usable once step 1 is done.
    const paste = h('textarea', { rows: 4, placeholder: 'Collez ici le code affiché par le forum', spellcheck: 'false', disabled: !account.pending });
    const validate = h('button', {
      class: 'button button-primary small',
      type: 'button',
      disabled: !account.pending,
      onclick: async (e) => {
        error.replaceChildren();
        e.target.disabled = true;
        try {
          changed(await api('forum/complete', { method: 'POST', body: { payload: paste.value } }));
        } catch (err) {
          error.replaceChildren(errorBox(err.message));
          e.target.disabled = false;
        }
      },
    }, 'Valider le code');
    const wait = h('span', { class: 'muted small', hidden: Boolean(account.pending) }, 'Après l’étape 1.');
    const step2 = h(
      'div',
      { class: 'field' },
      h('span', { class: 'field-label' }, '2. Collez le code affiché par le forum'),
      wait,
      paste,
      h('div', {}, validate),
    );
    const open = h('button', {
      class: 'button small',
      type: 'button',
      onclick: async (e) => {
        e.target.disabled = true;
        try {
          const { url } = await api('forum/connect', { method: 'POST' });
          link.replaceChildren(
            h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'button button-primary small' }, 'Ouvrir le forum et autoriser'),
          );
          paste.disabled = false;
          validate.disabled = false;
          wait.hidden = true;
        } catch (err) {
          error.replaceChildren(errorBox(err.message));
        }
        e.target.disabled = false;
      },
    }, account.pending ? 'Recommencer la connexion' : 'Connecter mon compte du forum');
    box.replaceChildren(
      topicLink(account),
      h('p', { class: 'muted small' },
        'Votre propre compte du forum Gladys : l’appli demande au forum une clé personnelle (lecture et écriture). ' +
          'Aucune adresse de retour : rien n’est exposé sur Internet.'),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '1. Autoriser l’appli sur le forum'), h('div', {}, open), link),
      step2,
      error,
    );
  }

  load();
  return box;
}
