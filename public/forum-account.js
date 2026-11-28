// -----------------------------------------------------------------------------
// Forum account (Discourse User API Key) of the person: copy/paste, no
// callback URL, nothing exposed on the Internet. Shown in « Mon compte »
// (or in « Réglages » when the accounts are turned off).
// -----------------------------------------------------------------------------

import { api, errorBox, h, loading } from './ui.js';

export function forumAccount({ onChange } = {}) {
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

  function render(account) {
    if (account.connected) {
      box.replaceChildren(
        h('p', { class: 'alert alert-ok' }, `Connecté en tant que ${account.username || '(inconnu)'} : vos messages « Je prends » sont postés à ce nom.`),
        h('button', {
          class: 'button small',
          type: 'button',
          onclick: async (e) => {
            if (!confirm('Déconnecter votre compte du forum ? La clé sera révoquée sur le forum.')) return;
            e.target.disabled = true;
            try {
              changed(await api('forum/disconnect', { method: 'POST' }));
            } catch (err) {
              alert(err.message);
              e.target.disabled = false;
            }
          },
        }, 'Déconnecter'),
      );
      return;
    }
    const error = h('div');
    const link = h('p');
    const paste = h('textarea', { rows: 4, placeholder: 'Collez ici le code affiché par le forum', spellcheck: 'false' });
    const step2 = h(
      'div',
      { class: 'field', hidden: !account.pending },
      h('span', { class: 'field-label' }, '2. Collez le code affiché par le forum'),
      paste,
      h('div', {}, h('button', {
        class: 'button button-primary small',
        type: 'button',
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
      }, 'Valider le code')),
      error,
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
          step2.hidden = false;
        } catch (err) {
          error.replaceChildren(errorBox(err.message));
        }
        e.target.disabled = false;
      },
    }, account.pending ? 'Recommencer la connexion' : 'Connecter mon compte du forum');
    box.replaceChildren(
      h('p', { class: 'muted small' },
        'Votre propre compte du forum Gladys : l’appli demande au forum une clé personnelle (lecture et écriture). ' +
          'Aucune adresse de retour : rien n’est exposé sur Internet.'),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '1. Autoriser l’appli sur le forum'), h('div', {}, open), link),
      step2,
    );
  }

  load();
  return box;
}
