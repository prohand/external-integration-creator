// -----------------------------------------------------------------------------
// « Notifications » (Mon compte, or Réglages when the accounts are off): this
// device subscribes to the notifications of the app (Web Push, see sw.js).
// -----------------------------------------------------------------------------

import { api, errorBox, formatDate, h, loading, notify } from './ui.js';
import { t, tn, ts } from './i18n.js';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** base64url -> bytes (the public key of the server, for the browser). */
function keyBytes(text) {
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function registration() {
  const reg = await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  return reg;
}

/** The block: state of this device, « Activer », « Désactiver », « Envoyer un essai », the other devices. */
export function pushSection() {
  const host = h('div', { class: 'push-box' }, loading());
  const intro = h('p', { class: 'muted small' },
    t('Une notification arrive sur cet appareil quand quelque chose vous attend : Claude arrêté, CI encore en échec, publication faite ou en échec, jeton qui expire bientôt.'),
    ' ',
    t('À activer sur chaque appareil (téléphone, ordinateur). Sur iPhone et iPad : installez d’abord l’appli sur l’écran d’accueil.'));

  const draw = async () => {
    if (!supported()) {
      host.replaceChildren(intro, h('div', { class: 'alert alert-info' },
        window.isSecureContext
          ? t('Ce navigateur ne sait pas recevoir de notifications ici. Sur iPhone et iPad : Safari → Partager → « Sur l’écran d’accueil », puis ouvrez l’appli installée.')
          : t('Les notifications demandent HTTPS (ou http://localhost) : passez par votre reverse proxy.')));
      return;
    }
    let info;
    let current = null;
    try {
      info = await api('push');
      const reg = await navigator.serviceWorker.getRegistration('sw.js');
      current = reg ? await reg.pushManager.getSubscription() : null;
    } catch (err) {
      host.replaceChildren(intro, errorBox(err.message));
      return;
    }
    const here = current && info.devices.some((d) => d.endpoint === current.endpoint) ? current : null;
    const message = h('div');
    const busy = (button, fn) => async () => {
      button.disabled = true;
      message.replaceChildren();
      try {
        await fn();
      } catch (err) {
        message.replaceChildren(errorBox(err.message));
        button.disabled = false;
      }
    };
    const enable = h('button', { class: 'button button-primary', type: 'button' }, t('Activer sur cet appareil'));
    enable.onclick = busy(enable, async () => {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error(t('Notifications refusées par le navigateur : autorisez-les pour ce site dans ses réglages, puis réessayez.'));
      const reg = await registration();
      // A subscription made with another key (data restored, another server): replaced.
      const old = await reg.pushManager.getSubscription();
      if (old) await old.unsubscribe().catch(() => {});
      const made = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(info.publicKey) });
      await api('push/subscribe', { method: 'POST', body: made.toJSON() });
      notify(t('Notifications activées sur cet appareil.'), { tone: 'ok' });
      draw();
    });
    const disable = h('button', { class: 'button', type: 'button' }, t('Désactiver sur cet appareil'));
    disable.onclick = busy(disable, async () => {
      await api('push/unsubscribe', { method: 'POST', body: { endpoint: here.endpoint } });
      await here.unsubscribe().catch(() => {});
      draw();
    });
    const test = h('button', { class: 'button', type: 'button' }, t('Envoyer un essai'));
    test.onclick = busy(test, async () => {
      const done = await api('push/test', { method: 'POST' });
      notify(tn(done.delivered, 'Notification d’essai envoyée à {n} appareil.', 'Notification d’essai envoyée à {n} appareils.'), { tone: 'ok' });
      test.disabled = false;
    });
    const remove = (device) => async (e) => {
      e.currentTarget.disabled = true;
      await api('push/unsubscribe', { method: 'POST', body: { endpoint: device.endpoint } }).catch(() => {});
      draw();
    };
    host.replaceChildren(...[
      intro,
      Notification.permission === 'denied'
        ? h('div', { class: 'alert alert-warn' }, t('Les notifications sont bloquées pour ce site dans ce navigateur : autorisez-les dans ses réglages.'))
        : null,
      h('p', {}, h('span', { class: `badge ${here ? 'st-done' : ''}` }, here ? t('Actives sur cet appareil') : t('Inactives sur cet appareil'))),
      h('div', { class: 'row' }, here ? disable : enable, info.devices.length ? test : null),
      info.devices.length
        ? h('ul', { class: 'list' }, info.devices.map((d) =>
            h('li', {},
              h('span', { class: 'list-main' },
                h('strong', {}, ts(d.device) || t('Appareil')),
                h('span', { class: 'muted small' }, ` ${t('depuis le {date}', { date: formatDate(d.createdAt) })}${here && d.endpoint === here.endpoint ? ` · ${t('cet appareil')}` : ''}`)),
              here && d.endpoint === here.endpoint ? null : h('button', { class: 'button small', type: 'button', onclick: remove(d) }, t('Retirer')))))
        : null,
      message,
    ].filter(Boolean));
  };
  draw();
  return host;
}
