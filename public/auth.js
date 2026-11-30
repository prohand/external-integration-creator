// -----------------------------------------------------------------------------
// Accounts, browser side: login page (password, authenticator app, passkey,
// recovery code), first setup, "Mon compte" and "Utilisateurs" pages.
// -----------------------------------------------------------------------------

import { api, ask, errorBox, field, formatDate, h, icon, loading, navId, notify, pageHead, setAuthView, setLoggedOutHandler, setView, statTiles } from './ui.js';
import { qrSvg } from './qr.js';
import { forumAccount } from './forum-account.js';
import { pushSection } from './push.js';
import { state } from './views/shared.js';

const auth = { me: null, onReady: null, onLeave: null };

export const currentUser = () => auth.me?.user ?? null;
export const isAdmin = () => currentUser()?.role === 'admin';
export const authDisabled = () => Boolean(auth.me?.authDisabled);

// --- base64url <-> bytes, WebAuthn calls ------------------------------------------

function toBytes(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function toB64url(buffer) {
  let bin = '';
  for (const byte of new Uint8Array(buffer)) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const passkeysPossible = () => window.isSecureContext && 'PublicKeyCredential' in window;

const PASSKEY_HELP =
  'Les clés d’accès demandent une adresse en HTTPS avec un nom de domaine (ou http://localhost). ' +
  'Passez par votre reverse proxy pour les utiliser.';

function webauthnError(err) {
  if (err?.name === 'NotAllowedError') return 'Opération annulée ou délai dépassé.';
  if (err?.name === 'InvalidStateError') return 'Cette clé d’accès est déjà enregistrée sur cet appareil.';
  if (err?.name === 'SecurityError') return PASSKEY_HELP;
  return err?.message || 'Erreur de la clé d’accès.';
}

async function createPasskey(options) {
  const publicKey = {
    ...options,
    challenge: toBytes(options.challenge),
    user: { ...options.user, id: toBytes(options.user.id) },
    excludeCredentials: options.excludeCredentials.map((c) => ({ ...c, id: toBytes(c.id) })),
  };
  const cred = await navigator.credentials.create({ publicKey });
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64url(cred.response.clientDataJSON),
      attestationObject: toB64url(cred.response.attestationObject),
      transports: cred.response.getTransports?.() ?? [],
    },
  };
}

async function getPasskey(options) {
  const publicKey = {
    ...options,
    challenge: toBytes(options.challenge),
    allowCredentials: options.allowCredentials.map((c) => ({ ...c, id: toBytes(c.id) })),
  };
  const cred = await navigator.credentials.get({ publicKey });
  const r = cred.response;
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64url(r.clientDataJSON),
      authenticatorData: toB64url(r.authenticatorData),
      signature: toB64url(r.signature),
      userHandle: r.userHandle ? toB64url(r.userHandle) : null,
    },
  };
}

// --- small dialogs ----------------------------------------------------------------

/** Asks the current password in a modal. Resolves to the password, or null. */
function askPassword(message = 'Confirmez avec votre mot de passe.') {
  return new Promise((resolve) => {
    const input = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    const dialog = h(
      'dialog',
      { class: 'modal' },
      h(
        'form',
        { method: 'dialog' },
        h('h2', {}, 'Confirmation'),
        h('p', {}, message),
        field('Mot de passe actuel', input),
        h(
          'div',
          { class: 'form-actions' },
          h('button', { class: 'button', type: 'submit', value: 'cancel', formnovalidate: true }, 'Annuler'),
          h('button', { class: 'button button-primary', type: 'submit', value: 'ok' }, 'Confirmer'),
        ),
      ),
    );
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok' ? input.value : null);
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

/** Calls `fn(body)`; if the server asks for the password, asks it and retries. */
async function withPassword(fn) {
  try {
    return await fn({});
  } catch (err) {
    if (!err.details?.needPassword) throw err;
    const password = await askPassword();
    if (password === null) return null;
    return fn({ password });
  }
}

/** Shows the recovery codes once, with copy and download buttons. */
function recoveryBox(codes, { onDone, doneLabel = 'J’ai mis mes codes en lieu sûr' } = {}) {
  const text = `Codes de secours — External Integration Studio (${currentUser()?.username ?? ''})\n` +
    'Chaque code ne sert qu’une fois.\n\n' + codes.join('\n') + '\n';
  const download = h('a', { class: 'button small', download: 'codes-de-secours.txt' }, 'Télécharger (.txt)');
  download.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  return h(
    'div',
    { class: 'alert alert-warn recovery' },
    h('strong', {}, 'Codes de secours : notez-les maintenant, ils ne seront plus affichés.'),
    h('p', { class: 'small' }, 'Ils remplacent la double authentification si vous perdez votre téléphone ou votre clé. Chaque code ne sert qu’une fois.'),
    h('ul', { class: 'codes' }, codes.map((c) => h('li', {}, h('code', {}, c)))),
    h(
      'div',
      { class: 'row' },
      h(
        'button',
        {
          class: 'button small',
          type: 'button',
          onclick: async (e) => {
            await navigator.clipboard?.writeText(text).catch(() => {});
            e.target.textContent = 'Copié';
          },
        },
        'Copier',
      ),
      download,
      onDone ? h('button', { class: 'button button-primary small', type: 'button', onclick: onDone }, doneLabel) : null,
    ),
  );
}

// --- start, login, setup -----------------------------------------------------------

async function refreshMe() {
  auth.me = await api('auth/me');
  return auth.me;
}

function setLoggedOut(loggedOut) {
  document.body.classList.toggle('logged-out', loggedOut);
}

/** Top bar: user name, account link, logout; "Utilisateurs" for admins. */
function renderUserBox() {
  const box = document.getElementById('user-box');
  const usersLink = document.querySelector('[data-nav="users"]');
  if (usersLink) usersLink.hidden = !isAdmin() || authDisabled();
  if (!box) return;
  const user = currentUser();
  if (!user || authDisabled()) {
    box.replaceChildren();
    return;
  }
  box.replaceChildren(
    h(
      'a',
      { href: '#/compte', class: 'user-link', 'data-nav': 'account', title: `Mon compte (${user.roleLabel})` },
      h('span', { class: 'user-avatar', 'aria-hidden': 'true' }, user.username.charAt(0).toUpperCase()),
      h('span', { class: 'user-name' }, user.username),
    ),
    h(
      'button',
      { class: 'button small user-logout', type: 'button', title: 'Déconnexion', 'aria-label': 'Déconnexion', onclick: logout },
      icon('logout', 15),
      h('span', { class: 'user-logout-label' }, 'Déconnexion'),
    ),
  );
}

async function logout() {
  auth.onLeave?.(); // live streams closed, the pending answers not drawn
  await api('auth/logout', { method: 'POST' }).catch(() => {});
  auth.me = null;
  location.hash = '#/';
  showLogin();
}

/**
 * Entry point: decides between setup, login, forced steps and the app.
 * `onReady` starts the app once the user is fully logged in; `onLeave` clears what
 * the app shows at logout (or when the session expires).
 */
export async function authStart(onReady, onLeave) {
  if (onReady) auth.onReady = onReady;
  if (onLeave) auth.onLeave = onLeave;
  setLoggedOutHandler(() => {
    if (auth.me?.user) {
      auth.me = null;
      auth.onLeave?.();
      showLogin('Session expirée : reconnectez-vous.');
    }
  });
  try {
    await refreshMe();
  } catch (err) {
    setAuthView(errorBox(err.message));
    return;
  }
  if (auth.me.needsSetup) return showSetup();
  if (!auth.me.user) return showLogin();
  if (auth.me.access !== 'full') return showForced();
  setLoggedOut(false);
  renderUserBox();
  return auth.onReady?.();
}

async function loggedIn(result) {
  if (result?.recoveryLeft !== undefined && result.recoveryLeft <= 3) {
    notify(`Il vous reste ${result.recoveryLeft} code(s) de secours : générez-en de nouveaux dans « Mon compte ».`, { tone: 'warn' });
  }
  return authStart();
}

function authCard(title, ...children) {
  setLoggedOut(true);
  renderUserBox();
  setAuthView(
    h(
      'section',
      { class: 'auth-card' },
      h('img', { class: 'auth-logo', src: 'favicon.svg', alt: '', width: 44, height: 44 }),
      h('h1', {}, title),
      ...children,
    ),
  );
}

function showLogin(notice) {
  const error = h('div');
  const username = h('input', { type: 'text', autocomplete: 'username webauthn', required: true, autocapitalize: 'none', spellcheck: 'false' });
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });

  const fail = (err) => error.replaceChildren(errorBox(err.message ?? String(err)));

  // `onError`: where to show the error (the second-factor page has its own box).
  const passkeyLogin = async (button, ticket, onError = fail) => {
    error.replaceChildren();
    button.disabled = true;
    try {
      const options = await api('auth/passkey/options', { method: 'POST', body: ticket ? { ticket } : {} });
      let credential;
      try {
        credential = await getPasskey(options);
      } catch (err) {
        throw new Error(webauthnError(err));
      }
      await loggedIn(await api('auth/passkey/login', { method: 'POST', body: { credential } }));
    } catch (err) {
      onError(err);
      button.disabled = false;
    }
  };

  const onSubmit = async (e) => {
    e.preventDefault();
    error.replaceChildren();
    const submit = e.target.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      const result = await api('auth/login', { method: 'POST', body: { username: username.value, password: password.value } });
      if (result.mfa) return showSecondFactor(result.mfa, passkeyLogin);
      await loggedIn(result);
    } catch (err) {
      fail(err);
      submit.disabled = false;
    }
    return undefined;
  };

  const passkeyButton = h('button', { class: 'button button-wide', type: 'button', onclick: (e) => passkeyLogin(e.currentTarget) }, icon('key'), 'Se connecter avec une clé d’accès');

  authCard(
    'Connexion',
    notice ? h('div', { class: 'alert alert-warn' }, notice) : null,
    h(
      'form',
      { class: 'auth-form', onsubmit: onSubmit },
      field('Nom d’utilisateur', username),
      field('Mot de passe', password),
      error,
      h('button', { class: 'button button-primary button-wide', type: 'submit' }, 'Se connecter'),
    ),
    h('p', { class: 'auth-sep' }, 'ou'),
    passkeysPossible() ? passkeyButton : h('p', { class: 'muted small' }, PASSKEY_HELP),
  );
  username.focus();
}

function showSecondFactor({ ticket, methods }, passkeyLogin) {
  const error = h('div');
  const fail = (err) => error.replaceChildren(errorBox(err.message));
  const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9 ]{6,7}', maxlength: 7, required: true, class: 'otp' });
  const recovery = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', required: true, placeholder: 'xxxxx-xxxxx' });

  const submit = (path, body) => async (e) => {
    e.preventDefault();
    error.replaceChildren();
    const button = e.target.querySelector('[type=submit]');
    button.disabled = true;
    try {
      await loggedIn(await api(path, { method: 'POST', body: { ticket, ...body() } }));
    } catch (err) {
      fail(err);
      button.disabled = false;
      if (/mot de passe/.test(err.message)) setTimeout(() => showLogin(err.message), 1500);
    }
  };

  const recoveryForm = h(
    'form',
    { class: 'auth-form', hidden: methods.includes('totp') || methods.includes('passkey'), onsubmit: submit('auth/login/recovery', () => ({ code: recovery.value })) },
    field('Code de secours', recovery, { hint: 'Un des 10 codes notés à l’activation. Il ne servira qu’une fois.' }),
    h('button', { class: 'button button-primary button-wide', type: 'submit' }, 'Valider'),
  );

  authCard(
    'Double authentification',
    methods.includes('totp')
      ? h(
          'form',
          { class: 'auth-form', onsubmit: submit('auth/login/totp', () => ({ code: code.value })) },
          field('Code de l’application d’authentification', code, { hint: '6 chiffres, renouvelés toutes les 30 secondes.' }),
          h('button', { class: 'button button-primary button-wide', type: 'submit' }, 'Valider'),
        )
      : null,
    methods.includes('passkey')
      ? [
          methods.includes('totp') ? h('p', { class: 'auth-sep' }, 'ou') : null,
          passkeysPossible()
            ? h('button', { class: 'button button-wide', type: 'button', onclick: (e) => { error.replaceChildren(); passkeyLogin(e.currentTarget, ticket, fail); } }, icon('key'), 'Utiliser ma clé d’accès')
            : h('p', { class: 'muted small' }, PASSKEY_HELP),
        ]
      : null,
    error,
    recoveryForm,
    methods.includes('recovery') && recoveryForm.hidden
      ? h('p', { class: 'small' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); recoveryForm.hidden = false; e.target.remove(); recovery.focus(); } }, 'Utiliser un code de secours'))
      : null,
    h('p', { class: 'small' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); showLogin(); } }, '← Retour')),
  );
  if (methods.includes('totp')) code.focus();
}

function showSetup() {
  const error = h('div');
  const code = h('input', { type: 'text', autocomplete: 'off', required: true, spellcheck: 'false', placeholder: 'XXXX-XXXX-XXXX' });
  const username = h('input', { type: 'text', autocomplete: 'username', required: true, value: 'admin' });
  const password = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: 12 });
  const confirmPw = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  authCard(
    'Première installation',
    h('p', {}, 'Créez le compte administrateur. Le code d’installation est affiché dans les journaux du conteneur :'),
    h('pre', { class: 'cmd' }, 'docker compose logs external-integration-studio | grep installation'),
    h(
      'form',
      {
        class: 'auth-form',
        onsubmit: async (e) => {
          e.preventDefault();
          error.replaceChildren();
          if (password.value !== confirmPw.value) return error.replaceChildren(errorBox('Les deux mots de passe sont différents.'));
          try {
            await loggedIn(await api('auth/setup', { method: 'POST', body: { code: code.value, username: username.value, password: password.value } }));
          } catch (err) {
            error.replaceChildren(errorBox(err.message));
          }
          return undefined;
        },
      },
      field('Code d’installation', code),
      field('Nom d’utilisateur', username),
      field('Mot de passe', password, { hint: '12 caractères minimum. Une phrase de plusieurs mots est idéale.' }),
      field('Confirmer le mot de passe', confirmPw),
      error,
      h('button', { class: 'button button-primary button-wide', type: 'submit' }, 'Créer le compte'),
    ),
  );
  code.focus();
}

/** Logged in, but the password must change or a 2nd factor must be added first. */
async function showForced() {
  setLoggedOut(true);
  renderUserBox();
  const logoutLink = h('p', { class: 'small' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); logout(); } }, 'Se déconnecter'));
  if (auth.me.access === 'password') {
    return authCard(
      'Nouveau mot de passe',
      h('p', {}, 'Votre mot de passe est temporaire : choisissez-en un nouveau pour continuer.'),
      passwordForm(() => authStart()),
      logoutLink,
    );
  }
  const account = await api('account');
  return authCard(
    'Double authentification',
    h('p', {}, 'Elle est obligatoire sur cette appli : ajoutez au moins une méthode pour continuer.'),
    mfaSection(account, { onChange: () => authStart(), forced: true }),
    logoutLink,
  );
}

// --- my account ---------------------------------------------------------------------

function passwordForm(onDone) {
  const error = h('div');
  const current = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: 12 });
  const confirmPw = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  return h(
    'form',
    {
      class: 'auth-form',
      onsubmit: async (e) => {
        e.preventDefault();
        error.replaceChildren();
        if (next.value !== confirmPw.value) return error.replaceChildren(errorBox('Les deux mots de passe sont différents.'));
        try {
          await api('account/password', { method: 'POST', body: { current: current.value, password: next.value } });
          error.replaceChildren(h('div', { class: 'alert alert-ok' }, 'Mot de passe changé. Vos autres sessions sont fermées.'));
          e.target.reset();
          onDone?.();
        } catch (err) {
          error.replaceChildren(errorBox(err.message));
        }
        return undefined;
      },
    },
    field('Mot de passe actuel', current),
    field('Nouveau mot de passe', next, { hint: '12 caractères minimum, sans votre nom d’utilisateur.' }),
    field('Confirmer', confirmPw),
    error,
    h('div', { class: 'form-actions' }, h('button', { class: 'button button-primary', type: 'submit' }, 'Changer le mot de passe')),
  );
}

function totpSetup(box, onEnabled) {
  const error = h('div');
  box.replaceChildren(loading());
  withPassword((body) => api('account/totp/setup', { method: 'POST', body }))
    .then((setup) => {
      if (!setup) return box.replaceChildren();
      const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 7, required: true, class: 'otp', 'aria-label': 'Code à 6 chiffres de l’application' });
      box.replaceChildren(
        h(
          'div',
          { class: 'totp-setup' },
          h('ol', {},
            h('li', {}, 'Ouvrez votre application d’authentification (Aegis, 2FAS, Google Authenticator, Bitwarden, 1Password…).'),
            h('li', {}, 'Scannez ce QR code, ou entrez la clé à la main.'),
            h('li', {}, 'Tapez le code à 6 chiffres affiché par l’application.'),
          ),
          h('div', { class: 'qr' }, qrSvg(setup.uri, { label: 'QR code à scanner avec l’application d’authentification' })),
          h('p', { class: 'small' }, 'Clé : ', h('code', { class: 'secret' }, setup.secret.replace(/(.{4})/g, '$1 ').trim())),
          h('p', { class: 'small' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); location.href = setup.uri; } }, 'Ouvrir dans l’application (sur ce téléphone)')),
          h(
            'form',
            {
              class: 'row',
              onsubmit: async (e) => {
                e.preventDefault();
                error.replaceChildren();
                try {
                  const result = await api('account/totp/enable', { method: 'POST', body: { code: code.value } });
                  onEnabled(result);
                } catch (err) {
                  error.replaceChildren(errorBox(err.message));
                }
              },
            },
            code,
            h('button', { class: 'button button-primary', type: 'submit' }, 'Valider le code'),
          ),
          error,
        ),
      );
      code.focus();
      return undefined;
    })
    .catch((err) => box.replaceChildren(errorBox(err.message)));
}

/** Second factors: authenticator app, passkeys, recovery codes. */
function mfaSection(account, { onChange, forced = false }) {
  const out = h('div', { class: 'mfa' });
  const message = h('div');
  const done = (result) => {
    if (result?.recoveryCodes) {
      out.replaceChildren(recoveryBox(result.recoveryCodes, { onDone: onChange, doneLabel: forced ? 'Continuer' : 'OK' }));
    } else onChange();
  };
  const run = async (fn) => {
    message.replaceChildren();
    try {
      const result = await fn();
      if (result !== null) done(result);
    } catch (err) {
      message.replaceChildren(errorBox(err.message));
    }
  };

  // Authenticator app.
  const totpBox = h('div');
  const totp = h(
    'div',
    { class: 'mfa-method' },
    h('div', { class: 'mfa-head' },
      h('h3', {}, 'Application d’authentification'),
      account.totp ? h('span', { class: 'badge st-done' }, 'activée') : h('span', { class: 'badge' }, 'non activée'),
    ),
    h('p', { class: 'muted small' }, 'Un code à 6 chiffres sur votre téléphone, renouvelé toutes les 30 secondes.'),
    account.totp
      ? h('button', {
          class: 'button small',
          type: 'button',
          onclick: async () => {
            if (!(await ask('Retirer l’application d’authentification ?', { ok: 'Retirer', danger: true }))) return;
            run(() => withPassword((body) => api('account/totp/disable', { method: 'POST', body })));
          },
        }, 'Retirer')
      : h('button', {
          class: 'button button-primary small',
          type: 'button',
          onclick: (e) => {
            e.currentTarget.hidden = true;
            totpSetup(totpBox, done);
          },
        }, 'Activer'),
    totpBox,
  );

  // Passkeys.
  const name = h('input', { type: 'text', placeholder: 'Nom (ex. Téléphone, YubiKey)', 'aria-label': 'Nom de la clé d’accès', maxlength: 60 });
  const addPasskey = async (button) => {
    button.disabled = true;
    await run(async () => {
      const options = await withPassword((body) => api('account/passkeys/options', { method: 'POST', body }));
      if (!options) return null;
      let credential;
      try {
        credential = await createPasskey(options);
      } catch (err) {
        throw new Error(webauthnError(err));
      }
      return api('account/passkeys', { method: 'POST', body: { credential, name: name.value } });
    });
    button.disabled = false;
  };
  const passkeys = h(
    'div',
    { class: 'mfa-method' },
    h('div', { class: 'mfa-head' },
      h('h3', {}, 'Clés d’accès (passkeys)'),
      h('span', { class: `badge ${account.passkeys ? 'st-done' : ''}` }, account.passkeys ? `${account.passkeys} enregistrée(s)` : 'aucune'),
    ),
    h('p', { class: 'muted small' }, 'Empreinte, visage, code PIN du téléphone ou clé de sécurité (YubiKey…). Protège contre l’hameçonnage, et permet de se connecter sans mot de passe.'),
    account.passkeyList.length
      ? h('ul', { class: 'list' }, account.passkeyList.map((p) =>
          h('li', {},
            h('span', { class: 'list-main' }, h('strong', {}, p.name), p.backedUp ? h('span', { class: 'badge badge-info' }, 'synchronisée') : null,
              h('span', { class: 'muted small' }, ` ajoutée le ${formatDate(p.createdAt)}${p.lastUsedAt ? `, utilisée le ${formatDate(p.lastUsedAt)}` : ''}`)),
            h('span', { class: 'row' },
              h('button', { class: 'button small', type: 'button', onclick: () => {
                const value = prompt('Nouveau nom de la clé d’accès :', p.name);
                if (value) run(() => api(`account/passkeys/${encodeURIComponent(p.id)}`, { method: 'PUT', body: { name: value } }));
              } }, 'Renommer'),
              h('button', { class: 'button small', type: 'button', onclick: async () => {
                if (!(await ask(`Supprimer la clé d’accès « ${p.name} » ? Pensez à la retirer aussi de l’appareil.`, { ok: 'Supprimer', danger: true }))) return;
                run(() => withPassword((body) => api(`account/passkeys/${encodeURIComponent(p.id)}/delete`, { method: 'POST', body })));
              } }, 'Supprimer'),
            ),
          )))
      : null,
    passkeysPossible()
      ? h('div', { class: 'row' }, name, h('button', { class: 'button button-primary small', type: 'button', onclick: (e) => addPasskey(e.currentTarget) }, 'Ajouter une clé d’accès'))
      : h('p', { class: 'alert alert-warn small' }, PASSKEY_HELP),
  );

  // Recovery codes.
  const recovery = account.mfa
    ? h(
        'div',
        { class: 'mfa-method' },
        h('div', { class: 'mfa-head' },
          h('h3', {}, 'Codes de secours'),
          h('span', { class: `badge ${account.recoveryLeft > 3 ? 'st-done' : 'badge-warn'}` }, `${account.recoveryLeft} restant(s)`),
        ),
        h('p', { class: 'muted small' }, 'Pour vous connecter si vous perdez votre téléphone ou votre clé. Générer de nouveaux codes annule les anciens.'),
        h('button', {
          class: 'button small',
          type: 'button',
          onclick: async () => {
            if (!(await ask('Générer 10 nouveaux codes ? Les anciens ne marcheront plus.', { ok: 'Générer' }))) return;
            run(() => withPassword((body) => api('account/recovery', { method: 'POST', body })));
          },
        }, 'Générer de nouveaux codes'),
      )
    : null;

  out.append(totp, passkeys, recovery ?? '', message);
  return out;
}

const UA_RULES = [
  [/Edg\//, 'Edge'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
const OS_RULES = [
  [/Android/, 'Android'],
  [/iPhone|iPad/, 'iOS'],
  [/Windows/, 'Windows'],
  [/Mac OS X/, 'macOS'],
  [/Linux/, 'Linux'],
];

function describeUa(ua) {
  const browser = UA_RULES.find(([re]) => re.test(ua))?.[1];
  const os = OS_RULES.find(([re]) => re.test(ua))?.[1];
  return [browser, os].filter(Boolean).join(' sur ') || (ua ? ua.slice(0, 40) : 'Inconnu');
}

const SETUP_STEPS = {
  installing: '1/3 · Téléchargement de Claude Code sur le serveur (environ 1 minute)…',
  starting: '2/3 · Démarrage de la connexion…',
  checking: 'Vérification du code…',
  saving: 'Enregistrement du jeton…',
};

/**
 * « Générer le jeton ici »: the official `claude setup-token` runs on the
 * server; the person signs in on any device (QR code for a phone) and pastes
 * the code. Claude Code is deleted from the server at the end.
 * `target`: 'personal' (Mon compte) or 'shared' (Réglages, administrators).
 */
export function claudeGenerator({ target, onDone }) {
  const box = h('div', { class: 'generator' });
  let timer = null;
  let lastState = null;

  const stopPolling = () => {
    clearInterval(timer);
    timer = null;
  };
  const call = async (path, body) => {
    try {
      return await api(path, { method: body === undefined ? 'GET' : 'POST', body });
    } catch (err) {
      stopPolling();
      render({ state: 'error', error: err.message });
      return null;
    }
  };
  const poll = () => {
    if (timer) return;
    timer = setInterval(async () => {
      if (!box.isConnected) return stopPolling();
      const status = await call('claude-token/generate');
      if (status && status.state !== lastState) render(status);
      return undefined;
    }, 1500);
  };
  const cancelButton = () =>
    h('button', {
      class: 'button small',
      type: 'button',
      onclick: async () => {
        stopPolling();
        await call('claude-token/generate/cancel', {});
        render({ state: 'idle' });
      },
    }, 'Annuler');

  function render(status) {
    lastState = status.state;
    const { state } = status;
    if (state === 'idle' || state === 'cancelled') {
      stopPolling();
      box.replaceChildren(
        h('button', {
          class: 'button button-primary small',
          type: 'button',
          disabled: status.busy,
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            const started = await call('claude-token/generate', { target });
            if (started) {
              render(started);
              poll();
            }
          },
        }, icon('key'), 'Générer le jeton ici (sans ordinateur)'),
        h('p', { class: 'muted small' },
          status.busy
            ? 'Une autre génération est en cours : réessayez dans quelques minutes.'
            : 'Le serveur télécharge Claude Code le temps de la génération (environ 400 Mo, supprimés à la fin). Vous vous connectez à Claude sur n’importe quel appareil, un téléphone par exemple.'),
      );
      return;
    }
    if (SETUP_STEPS[state]) {
      box.replaceChildren(h('div', { class: 'gen-step' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), SETUP_STEPS[state]), cancelButton());
      poll();
      return;
    }
    if (state === 'waiting_code') {
      const code = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', placeholder: 'Collez le code affiché après la connexion', required: true });
      const error = h('div');
      box.replaceChildren(
        h('ol', { class: 'gen-list' },
          h('li', {}, 'Ouvrez ce lien et connectez-vous à votre compte Claude (Pro, Max, Team ou Enterprise) :',
            h('div', { class: 'row' },
              h('a', { class: 'button button-primary small', href: status.url, target: '_blank', rel: 'noopener noreferrer' }, 'Se connecter à Claude'),
              h('button', {
                class: 'button small',
                type: 'button',
                onclick: async (e) => {
                  await navigator.clipboard?.writeText(status.url).catch(() => {});
                  e.target.textContent = 'Lien copié';
                },
              }, 'Copier le lien'),
            ),
            h('details', { class: 'gen-qr' }, h('summary', {}, 'Ou scannez ce QR code avec votre téléphone'), h('div', { class: 'qr' }, qrSvg(status.url, { size: 200, label: 'QR code du lien de connexion à Claude' })))),
          h('li', {}, 'Après la connexion, Claude affiche un code : copiez-le et collez-le ici.',
            h('form', {
              class: 'row',
              onsubmit: async (e) => {
                e.preventDefault();
                error.replaceChildren();
                try {
                  render(await api('claude-token/generate/code', { method: 'POST', body: { code: code.value.trim() } }));
                } catch (err) {
                  error.replaceChildren(errorBox(err.message));
                }
              },
            }, code, h('button', { class: 'button button-primary small', type: 'submit' }, 'Valider'))),
        ),
        error,
        cancelButton(),
      );
      poll();
      return;
    }
    stopPolling();
    if (state === 'done') {
      box.replaceChildren(h('div', { class: 'alert alert-ok' }, 'Jeton Claude enregistré. Claude Code a été supprimé du serveur.'));
      setTimeout(() => onDone?.(), 1500);
      return;
    }
    // error
    box.replaceChildren(
      errorBox(status.error || 'La génération a échoué.'),
      h('p', { class: 'small' }, 'Autre solution : sur n’importe quel ordinateur ou serveur Linux, lancez :'),
      h('pre', { class: 'cmd' }, 'docker run --rm -it node:22 npx -y @anthropic-ai/claude-code@latest setup-token'),
      h('p', { class: 'muted small' }, 'puis collez le jeton affiché à la fin dans le champ ci-dessus.'),
      h('button', { class: 'button small', type: 'button', onclick: () => render({ state: 'idle' }) }, 'Réessayer'),
    );
  }

  // On load, only a generation still running is picked up again (not the
  // end of an earlier one).
  call('claude-token/generate').then((status) => {
    if (!status) return;
    render(['done', 'error', 'cancelled'].includes(status.state) ? { state: 'idle', busy: status.busy } : status);
  });
  return box;
}

const TEST_STEPS = {
  installing: '1/2 · Téléchargement de Claude Code sur le serveur (environ 1 minute)…',
  running: '2/2 · Question envoyée à Claude avec le jeton…',
};

/**
 * « Tester le jeton Claude »: the official Claude Code runs on the server
 * with the saved token and asks Claude a one-word question. Claude Code is
 * deleted from the server at the end.
 * `target`: 'personal' (Mon compte) or 'shared' (Réglages, administrators).
 */
export function claudeTester({ target }) {
  const box = h('div', { class: 'generator' });
  let timer = null;
  let lastState = null;

  const stopPolling = () => {
    clearInterval(timer);
    timer = null;
  };
  const call = async (path, body) => {
    try {
      return await api(path, { method: body === undefined ? 'GET' : 'POST', body });
    } catch (err) {
      stopPolling();
      render({ state: 'error', error: err.message });
      return null;
    }
  };
  const poll = () => {
    if (timer) return;
    timer = setInterval(async () => {
      if (!box.isConnected) return stopPolling();
      const status = await call('claude-token/test');
      if (status && status.state !== lastState) render(status);
      return undefined;
    }, 1500);
  };
  const startButton = (label, disabled = false) =>
    h('button', {
      class: 'button small',
      type: 'button',
      disabled,
      onclick: async (e) => {
        e.currentTarget.disabled = true;
        const started = await call('claude-token/test', { target });
        if (started) {
          render(started);
          poll();
        }
      },
    }, icon('flask'), label);

  function render(status) {
    lastState = status.state;
    const { state } = status;
    if (TEST_STEPS[state]) {
      box.replaceChildren(
        h('div', { class: 'gen-step' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), TEST_STEPS[state]),
        h('button', {
          class: 'button small',
          type: 'button',
          onclick: async () => {
            stopPolling();
            render(await call('claude-token/test/cancel', {}) ?? { state: 'idle' });
          },
        }, 'Annuler'),
      );
      poll();
      return;
    }
    stopPolling();
    if (state === 'done') {
      box.replaceChildren(h('div', { class: 'alert alert-ok' }, status.message || 'Le jeton fonctionne.'), startButton('Tester à nouveau'));
      return;
    }
    if (state === 'error') {
      box.replaceChildren(errorBox(status.error || 'Le test a échoué.'), startButton('Tester à nouveau'));
      return;
    }
    // idle, cancelled
    box.replaceChildren(
      startButton('Tester le jeton Claude', status.busy),
      h('p', { class: 'muted small' },
        status.busy
          ? 'Un autre test est en cours : réessayez dans une minute.'
          : 'Le serveur télécharge Claude Code (supprimé à la fin) et pose une question très courte à Claude avec ce jeton. Environ 1 minute ; utilise un tout petit peu de l’abonnement.'),
    );
  }

  // On load, only a test still running is picked up again.
  call('claude-token/test').then((status) => {
    if (!status) return;
    render(['done', 'error', 'cancelled'].includes(status.state) ? { state: 'idle', busy: status.busy } : status);
  });
  return box;
}

/** Personal GitHub token and target account: this person's launches use them. */
function githubSection(account, refresh) {
  const message = h('div');
  const result = h('div');
  const token = h('input', {
    type: 'password',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: account.githubTokenSet ? `Réglé (${account.githubTokenHint}) : collez-en un autre pour le remplacer` : 'github_pat_…',
    'aria-label': 'Jeton GitHub personnel',
  });
  const owner = h('input', { type: 'text', value: account.githubOwner, spellcheck: 'false', placeholder: 'Vide = le compte du jeton (ou le compte commun)' });
  const save = async (body) => {
    message.replaceChildren();
    try {
      await api('account/github', { method: 'PUT', body });
      refresh();
    } catch (err) {
      message.replaceChildren(errorBox(err.message));
    }
  };
  const check = async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    result.replaceChildren(loading('Test du jeton…'));
    try {
      const r = await api('github/check', { method: 'POST', body: { target: 'personal' } });
      result.replaceChildren(
        r.login ? h('p', { class: 'small' }, `Compte du jeton : ${r.login} · type : ${r.tokenType}${r.expiresAt ? ` · expire le ${formatDate(r.expiresAt)}` : ''}`) : '',
        h('div', { class: `alert ${r.ok ? 'alert-ok' : 'alert-warn'}` }, r.message),
        r.permissions?.length
          ? h('ul', { class: 'list' }, r.permissions.map((p) =>
              h('li', {},
                h('span', { class: 'list-main' }, `${p.status === 'ok' ? '✓' : p.status === 'missing' ? '✗' : '?'} ${p.label}`),
                h('span', { class: 'muted small' }, p.note ?? `sert à ${p.use}`))))
          : '',
      );
    } catch (err) {
      result.replaceChildren(errorBox(err.message));
    }
    button.disabled = false;
  };
  const status = account.githubTokenSet
    ? h('div', { class: 'alert alert-ok' }, `Vos lancements utilisent votre propre jeton GitHub (${account.githubTokenHint}).`)
    : account.sharedGithubToken
      ? h('div', { class: 'alert alert-info' }, 'Aucun jeton personnel : vos lancements utilisent le jeton GitHub commun (Réglages).')
      : h('div', { class: 'alert alert-warn' }, 'Aucun jeton GitHub : ni personnel, ni commun. Les lancements réels sont impossibles.');
  return h(
    'div',
    { class: 'mfa-method' },
    h('div', { class: 'mfa-head' },
      h('h3', {}, 'Jeton GitHub personnel'),
      h('span', { class: `badge ${account.githubTokenSet ? 'st-done' : ''}` }, account.githubTokenSet ? 'réglé' : 'non réglé'),
    ),
    h('p', { class: 'muted small' },
      'Facultatif. Un jeton fine-grained (github_pat_…) avec les droits listés dans le README. Les dépôts que vous lancez sont créés avec ce jeton, et leur suivi (Claude, publication) l’utilise ensuite. Jamais réaffiché.'),
    status,
    h('div', { class: 'row' },
      token,
      h('button', { class: 'button button-primary small', type: 'button', onclick: () => token.value.trim() && save({ token: token.value.trim() }) }, 'Enregistrer'),
      account.githubTokenSet
        ? h('button', { class: 'button small', type: 'button', onclick: async () => (await ask('Effacer votre jeton GitHub ? Vos lancements utiliseront le jeton commun.', { ok: 'Effacer', danger: true })) && save({ token: null }) }, 'Effacer')
        : null,
    ),
    h('label', { class: 'field' },
      h('span', { class: 'field-label' }, 'Compte ou organisation cible'),
      h('span', { class: 'row' }, owner, h('button', { class: 'button small', type: 'button', onclick: () => save({ owner: owner.value.trim() }) }, 'Enregistrer'))),
    message,
    h('button', { class: 'button small', type: 'button', onclick: check }, 'Tester le jeton GitHub que j’utilise'),
    result,
  );
}

/** Personal Claude token: launches by this person use their own subscription. */
function claudeSection(account, refresh) {
  const message = h('div');
  const input = h('input', {
    type: 'password',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: account.claudeTokenSet ? 'Réglé : collez-en un autre pour le remplacer' : 'Collez le jeton de « claude setup-token »',
    'aria-label': 'Jeton Claude personnel',
  });
  const save = async (token) => {
    message.replaceChildren();
    try {
      await api('account/claude-token', { method: 'PUT', body: { token } });
      refresh();
    } catch (err) {
      message.replaceChildren(errorBox(err.message));
    }
  };
  const status = account.claudeTokenBadFormat
    ? h('div', { class: 'alert alert-error' },
        `Le jeton enregistré (${account.claudeTokenHint}) n’a pas le format d’un jeton Claude : Claude le refusera. `,
        'Un jeton commence par « sk-ant-oat01- » (la longue ligne affichée à la fin de « claude setup-token ») ; le code affiché après la connexion n’est pas le jeton. Remplacez-le ci-dessous.')
    : account.claudeTokenSet
    ? h('div', { class: 'alert alert-ok' }, `Vos lancements utilisent votre propre abonnement Claude. Jeton enregistré : ${account.claudeTokenHint}.`)
    : h('div', { class: 'alert alert-warn' }, 'Aucun jeton : Claude ne travaillera pas sur vos lancements. Il n’y a pas de jeton commun : chacun utilise son propre abonnement Claude.');
  return h(
    'div',
    { class: 'mfa-method' },
    h('div', { class: 'mfa-head' },
      h('h3', {}, 'Jeton Claude personnel'),
      h('span', { class: `badge ${account.claudeTokenSet ? 'st-done' : ''}` }, account.claudeTokenSet ? 'réglé' : 'non réglé'),
    ),
    h('p', { class: 'muted small' },
      'Abonnement Pro, Max, Team ou Enterprise : pas de clé API, pas de facturation à l’usage. Le jeton est valable 1 an. Il est enregistré dans chaque dépôt que vous lancez (secret CLAUDE_CODE_OAUTH_TOKEN) et n’est jamais réaffiché.'),
    status,
    account.claudeTokenSet ? claudeTester({ target: 'personal' }) : null,
    claudeGenerator({ target: 'personal', onDone: refresh }),
    h('p', { class: 'muted small' }, 'Ou, si vous avez déjà un jeton (commande ', h('code', {}, 'claude setup-token'), ' sur un ordinateur), collez-le ici :'),
    h('div', { class: 'row' },
      input,
      h('button', { class: 'button button-primary small', type: 'button', onclick: () => input.value.trim() && save(input.value.trim()) }, 'Enregistrer'),
      account.claudeTokenSet
        ? h('button', { class: 'button small', type: 'button', onclick: async () => (await ask('Effacer votre jeton Claude ? Les dépôts déjà lancés gardent le leur.', { ok: 'Effacer', danger: true })) && save(null) }, 'Effacer')
        : null,
    ),
    message,
  );
}

function sessionsSection(account, refresh) {
  const message = h('div');
  const act = async (path) => {
    try {
      await api(path, { method: 'POST' });
      refresh();
    } catch (err) {
      message.replaceChildren(errorBox(err.message));
    }
  };
  return h(
    'div',
    {},
    h('div', { class: 'table-wrap' }, h('table', { class: 'table table-stack' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Appareil'), h('th', {}, 'Adresse IP'), h('th', {}, 'Connexion'), h('th', {}, 'Dernière activité'), h('th', {}, ''))),
      h('tbody', {}, account.sessionList.map((s) =>
        h('tr', {},
          h('td', { 'data-label': 'Appareil' }, h('span', {}, describeUa(s.userAgent), s.current ? [' ', h('span', { class: 'badge st-done' }, 'cette session')] : null)),
          h('td', { 'data-label': 'Adresse IP' }, h('code', {}, s.ip || '?')),
          h('td', { 'data-label': 'Connexion' }, formatDate(s.createdAt), h('div', { class: 'muted small' }, s.method)),
          h('td', { 'data-label': 'Dernière activité' }, formatDate(s.lastSeenAt)),
          h('td', { class: s.current ? 'td-empty' : 'td-actions' }, s.current ? null : h('button', { class: 'button small', type: 'button', onclick: () => act(`account/sessions/${encodeURIComponent(s.id)}/revoke`) }, 'Fermer')),
        ))),
    )),
    account.sessionList.length > 1
      ? h('button', { class: 'button small', type: 'button', onclick: () => act('account/sessions/revoke-others') }, 'Fermer toutes les autres sessions')
      : null,
    message,
  );
}

/** End of the token this person uses, when known: a line, in orange in its last 7 days. */
function tokenEnd(kind, view) {
  if (!view) return null;
  const over = new Date(view.expiresAt).getTime() <= Date.now();
  const when = new Date(view.expiresAt).toLocaleDateString('fr-FR');
  const text = over
    ? `Le jeton ${kind} utilisé a expiré le ${when} : remplacez-le.`
    : `Le jeton ${kind} utilisé expire le ${when} (${view.days < 1 ? 'aujourd’hui' : `dans ${view.days} jour${view.days > 1 ? 's' : ''}`})${kind === 'Claude' ? ' : un jeton Claude dure un an' : ''}.`;
  return view.soon ? h('div', { class: `alert ${over ? 'alert-error' : 'alert-warn'}` }, text, ' Une alerte part chaque jour d’ici là.') : h('p', { class: 'muted small' }, text);
}

export async function showAccount() {
  if (authDisabled()) {
    return setView(pageHead({ title: 'Mon compte' }), h('div', { class: 'alert alert-info' }, 'Comptes désactivés (NO_PASSWORD=true) : c’est le reverse proxy qui authentifie.'));
  }
  const head = pageHead({ title: 'Mon compte', intro: 'Vos réglages à vous : sécurité, jetons GitHub et Claude, compte du forum et sessions.' });
  const nav = navId();
  setView(head, loading());
  let account;
  try {
    account = await api('account');
  } catch (err) {
    return nav === navId() ? setView(head, errorBox(err.message)) : undefined;
  }
  if (nav !== navId()) return undefined; // another page opened meanwhile
  const refresh = async () => {
    await refreshMe().catch(() => {});
    // The personal tokens change what the other pages offer (launch, Claude…).
    state.status = await api('status').catch(() => state.status);
    renderUserBox();
    if (nav === navId()) showAccount();
  };
  return setView(
    head,
    statTiles([
      { label: 'Utilisateur', value: account.username },
      { label: 'Rôle', value: account.roleLabel },
      { label: 'Double authentification', value: account.mfa ? 'Active' : 'Inactive', tone: account.mfa ? 'ok' : 'warn' },
      { label: 'Dernière connexion', value: account.lastLoginAt ? formatDate(account.lastLoginAt) : '—' },
    ]),
    h('section', { class: 'panel' }, h('h2', {}, 'Double authentification'),
      !account.mfa ? h('div', { class: 'alert alert-warn' }, 'Aucune double authentification : votre compte n’est protégé que par le mot de passe.') : null,
      mfaSection(account, { onChange: refresh })),
    account.role === 'viewer' ? null : h('section', { class: 'panel' }, h('h2', {}, 'GitHub'), tokenEnd('GitHub', state.status?.tokens?.github), githubSection(account, refresh)),
    account.role === 'viewer' ? null : h('section', { class: 'panel' }, h('h2', {}, 'Claude'), tokenEnd('Claude', state.status?.tokens?.claude), claudeSection(account, refresh)),
    account.role === 'viewer'
      ? null
      : h('section', { class: 'panel' }, h('h2', {}, 'Forum Gladys'), forumAccount(),
          h('p', { class: 'muted small' }, 'Les lancements sont annoncés par lot, dans un seul message « Je prends : » du sujet des intégrations candidates, préparé et posté depuis « Mes intégrations ».')),
    h('section', { class: 'panel' }, h('h2', {}, 'Notifications'), pushSection()),
    h('section', { class: 'panel' }, h('h2', {}, 'Mot de passe'), passwordForm()),
    h('section', { class: 'panel' }, h('h2', {}, 'Sessions ouvertes'), sessionsSection(account, refresh)),
  );
}

// --- users (administrators) -----------------------------------------------------------

export async function showUsers(notice) {
  if (authDisabled()) {
    return setView(pageHead({ title: 'Utilisateurs' }), h('div', { class: 'alert alert-info' }, 'Comptes désactivés (NO_PASSWORD=true).'));
  }
  if (!isAdmin()) return setView(pageHead({ title: 'Utilisateurs' }), errorBox('Réservé aux administrateurs.'));
  const head = pageHead({ title: 'Utilisateurs', intro: 'Comptes, rôles, règles de sécurité et journal des actions sensibles.' });
  const nav = navId();
  setView(head, loading());
  let data;
  let audit;
  try {
    [data, audit] = await Promise.all([api('users'), api('users/audit')]);
  } catch (err) {
    return nav === navId() ? setView(head, errorBox(err.message)) : undefined;
  }
  if (nav !== navId()) return undefined; // another page opened meanwhile
  const me = currentUser();
  const message = h('div', { class: 'notice' }, notice ?? null);
  // The page is redrawn after each change: the notice goes into the new one.
  const showTempPassword = (username, password) =>
    showUsers(
      h('div', { class: 'alert alert-ok' },
        `Mot de passe temporaire de ${username} : `, h('code', { class: 'secret' }, password),
        h('div', { class: 'small' }, 'Transmettez-le par un canal sûr. Il devra être changé à la première connexion. Il ne sera plus affiché.')),
    );
  const act = async (fn, after) => {
    message.replaceChildren();
    try {
      const result = await fn();
      if (after) after(result);
      else showUsers();
    } catch (err) {
      message.replaceChildren(errorBox(err.message));
    }
  };

  // Security policy.
  const requireMfa = h('input', {
    type: 'checkbox',
    checked: data.security.requireMfa,
    onchange: (e) => act(() => api('security', { method: 'PUT', body: { requireMfa: e.target.checked } })),
  });

  // New user.
  const username = h('input', { type: 'text', required: true, autocomplete: 'off', spellcheck: 'false' });
  const role = h('select', {}, data.roles.map((r) => h('option', { value: r.key, selected: r.key === 'member' }, r.label)));
  const password = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Vide = généré' });
  const createForm = h(
    'form',
    {
      class: 'user-create',
      onsubmit: (e) => {
        e.preventDefault();
        act(
          () => api('users', { method: 'POST', body: { username: username.value, role: role.value, password: password.value || undefined } }),
          (result) => {
            if (result.password) showTempPassword(result.user.username, result.password);
            else showUsers(h('div', { class: 'alert alert-ok' }, `Compte ${result.user.username} créé (mot de passe temporaire à changer à la première connexion).`));
          },
        );
      },
    },
    field('Nom d’utilisateur', username),
    field('Rôle', role),
    field('Mot de passe temporaire', password),
    h('button', { class: 'button button-primary', type: 'submit' }, 'Créer'),
  );

  const userRow = (u) => {
    const self = u.id === me?.id;
    const roleSelect = h(
      'select',
      { 'aria-label': `Rôle de ${u.username}`, onchange: (e) => act(() => api(`users/${u.id}`, { method: 'PUT', body: { role: e.target.value } })) },
      data.roles.map((r) => h('option', { value: r.key, selected: r.key === u.role }, r.label)),
    );
    const mfa = [u.totp ? 'appli' : null, u.passkeys ? `${u.passkeys} clé(s)` : null].filter(Boolean).join(' + ');
    const menu = h(
      'details',
      { class: 'menu' },
      h('summary', { class: 'button small' }, 'Actions'),
      h('div', { class: 'menu-items' },
        h('button', { type: 'button', onclick: async () => {
          if (await ask(`Réinitialiser le mot de passe de ${u.username} ? Un mot de passe temporaire sera généré.`, { ok: 'Réinitialiser' })) {
            act(() => api(`users/${u.id}/password`, { method: 'POST', body: {} }), (r) => showTempPassword(u.username, r.password));
          }
        } }, 'Réinitialiser le mot de passe'),
        h('button', { type: 'button', disabled: !u.mfa, onclick: async () => {
          if (await ask(`Retirer la double authentification de ${u.username} (appli, clés d’accès, codes de secours) ?`, { ok: 'Retirer', danger: true })) act(() => api(`users/${u.id}/reset-mfa`, { method: 'POST' }));
        } }, 'Réinitialiser la double authentification'),
        h('button', { type: 'button', disabled: !u.sessions, onclick: () => act(() => api(`users/${u.id}/sessions/revoke`, { method: 'POST' })) }, 'Fermer ses sessions'),
        self ? null : h('button', { type: 'button', onclick: () => act(() => api(`users/${u.id}`, { method: 'PUT', body: { disabled: !u.disabled } })) }, u.disabled ? 'Réactiver' : 'Désactiver'),
        self ? null : h('button', { type: 'button', class: 'danger', onclick: async () => {
          if (await ask(`Supprimer définitivement le compte ${u.username} ?`, { ok: 'Supprimer', danger: true })) act(() => api(`users/${u.id}`, { method: 'DELETE' }));
        } }, 'Supprimer'),
      ),
    );
    return h('tr', { class: u.disabled ? 'row-disabled' : null },
      h('td', { class: 'td-title' }, h('strong', {}, u.username), self ? h('span', { class: 'muted small' }, ' (vous)') : null,
        u.disabled ? [' ', h('span', { class: 'badge badge-warn' }, 'désactivé')] : null,
        u.mustChangePassword ? [' ', h('span', { class: 'badge' }, 'mot de passe temporaire')] : null),
      h('td', { 'data-label': 'Rôle' }, roleSelect),
      h('td', { 'data-label': 'Double auth.' }, mfa ? h('span', { class: 'badge st-done' }, mfa) : h('span', { class: `badge ${data.security.requireMfa ? 'badge-warn' : ''}` }, 'aucune')),
      h('td', { 'data-label': 'Dernière connexion' }, u.lastLoginAt ? formatDate(u.lastLoginAt) : '—', u.sessions ? h('div', { class: 'muted small' }, `${u.sessions} session(s)`) : null),
      h('td', { class: 'td-actions' }, menu),
    );
  };

  return setView(
    head,
    h('section', { class: 'panel' },
      h('label', { class: 'check-line' }, requireMfa, ' Double authentification obligatoire pour tous'),
      h('p', { class: 'muted small' }, 'Les comptes sans double authentification devront en ajouter une à leur prochaine connexion avant de pouvoir utiliser l’appli.'),
    ),
    message,
    h('section', { class: 'panel' },
      h('h2', {}, 'Comptes'),
      h('div', { class: 'table-wrap' },
        h('table', { class: 'table table-stack' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Utilisateur'), h('th', {}, 'Rôle'), h('th', {}, 'Double auth.'), h('th', {}, 'Dernière connexion'), h('th', {}, ''))),
          h('tbody', {}, data.users.map(userRow)),
        )),
      h('p', { class: 'muted small' }, 'Administrateur : tout, dont les jetons et les comptes. Membre : lance et publie des intégrations. Lecteur : consulte seulement.'),
    ),
    h('section', { class: 'panel' }, h('h2', {}, 'Nouveau compte'), createForm),
    h('section', { class: 'panel' },
      h('h2', {}, 'Journal'),
      h('div', { class: 'table-wrap' },
        h('table', { class: 'table table-compact table-stack' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Action'), h('th', {}, 'Date'), h('th', {}, 'Par'), h('th', {}, 'Compte visé'), h('th', {}, 'IP'))),
          h('tbody', {}, audit.entries.map((e) =>
            h('tr', { class: e.ok ? null : 'row-fail' },
              h('td', { class: 'td-title' }, e.action),
              h('td', { 'data-label': 'Date' }, formatDate(e.at)),
              h('td', { 'data-label': 'Par', class: e.actor ? null : 'td-empty' }, e.actor ?? ''),
              h('td', { 'data-label': 'Compte visé', class: e.target ? null : 'td-empty' }, e.target ?? ''),
              h('td', { 'data-label': 'IP', class: e.ip ? null : 'td-empty' }, e.ip ? h('code', {}, e.ip) : ''),
            ))),
        )),
    ),
  );
}
