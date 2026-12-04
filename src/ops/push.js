// -----------------------------------------------------------------------------
// Web Push: notifications on the phones and browsers where the app is opened
// or installed (PWA), without any outside service to set up. Only node:crypto:
//   - VAPID (RFC 8292): the server signs a short token (ES256) with its own key
//     pair, made at the first use and kept in state.json;
//   - the message is encrypted for the browser (RFC 8291, aes128gcm): the push
//     service (Google, Mozilla, Apple, Microsoft) only carries it.
// A subscription is the address the browser gave: only the addresses of the
// known push services are accepted (the server never calls another host).
// -----------------------------------------------------------------------------

import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { log } from '../log.js';
import { msg, translate } from '../i18n.js';

const b64 = (buffer) => Buffer.from(buffer).toString('base64url');
const unb64 = (text) => Buffer.from(String(text ?? ''), 'base64url');

// Push services of the browsers: Chrome, Edge and Android (FCM), Firefox, Safari and iOS, old Edge.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];
export const MAX_SUBSCRIPTIONS = 10; // devices per person
const TTL_SECONDS = 24 * 3600; // kept a day by the push service while the device is off
const MAX_TEXT = 300;

/** True for the address of a known push service (https). */
export function isPushEndpoint(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && !url.username && !url.password && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

/** A new VAPID key pair: { publicKey (65 bytes, base64url), privateKey (32 bytes, base64url) }. */
export function newVapidKeys() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { publicKey: b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x), unb64(jwk.y)])), privateKey: jwk.d };
}

/** « Authorization: vapid t=…, k=… » for the push service of `endpoint`. */
export function vapidHeader(endpoint, keys, subject, now = Date.now()) {
  const publicKey = unb64(keys.publicKey);
  const key = createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64(publicKey.subarray(1, 33)), y: b64(publicKey.subarray(33, 65)) },
  });
  const unsigned = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64(
    JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }),
  )}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64(signature)}, k=${keys.publicKey}`;
}

/**
 * Body of a push message (RFC 8291, one aes128gcm record) for a subscription
 * ({ keys: { p256dh, auth } }). `salt` and `local` (an ECDH object) only for the tests.
 */
export function encryptPayload(subscription, payload, { salt = randomBytes(16), local } = {}) {
  const clientKey = unb64(subscription.keys?.p256dh);
  const authSecret = unb64(subscription.keys?.auth);
  if (clientKey.length !== 65 || clientKey[0] !== 4 || authSecret.length !== 16) throw new Error('abonnement invalide');
  const ecdh = local ?? createECDH('prime256v1');
  if (!local) ecdh.generateKeys();
  const serverKey = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(clientKey);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), clientKey, serverKey]), 32));
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  // 0x02: the last (and only) record.
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(serverKey.length, 20);
  return Buffer.concat([header, serverKey, encrypted]);
}

/** What a browser sent to subscribe, checked: { endpoint, keys } or null. */
export function cleanSubscription(body) {
  const endpoint = String(body?.endpoint ?? '');
  const p256dh = String(body?.keys?.p256dh ?? '');
  const auth = String(body?.keys?.auth ?? '');
  if (endpoint.length > 1000 || !isPushEndpoint(endpoint)) return null;
  if (unb64(p256dh).length !== 65 || unb64(auth).length !== 16) return null;
  return { endpoint, keys: { p256dh, auth } };
}

const short = (text) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 1)}…` : clean;
};

export class Push {
  /**
   * @param {object} o
   * @param {import('../db.js').Db} o.db - subscriptions in state.push, the private key in state.secrets
   * @param {string} o.subject - who sends, for the push services (an https: or mailto: address)
   */
  constructor({ db, subject, timeoutMs = 10_000, fetch: fetcher = fetch }) {
    this.db = db;
    this.subject = subject;
    this.timeoutMs = timeoutMs;
    this.fetch = fetcher;
    this.sent = 0;
    this.failed = 0;
  }

  /** The key pair of the server, made at the first use. */
  async keys() {
    const known = this.db.state.push?.publicKey && this.db.state.secrets?.vapidPrivateKey;
    if (!known) {
      await this.db.update((state) => {
        if (state.push?.publicKey && state.secrets?.vapidPrivateKey) return;
        const made = newVapidKeys();
        // New keys: the browsers subscribed with the old public key would refuse the messages.
        state.push = { publicKey: made.publicKey, subscriptions: [] };
        state.secrets.vapidPrivateKey = made.privateKey;
      });
    }
    return { publicKey: this.db.state.push.publicKey, privateKey: this.db.state.secrets.vapidPrivateKey };
  }

  subscriptionsOf(userId) {
    return (this.db.state.push?.subscriptions ?? []).filter((s) => s.userId === userId);
  }

  /** True when one of `userIds` has a device subscribed. */
  has(userIds) {
    const ids = new Set(userIds ?? []);
    return (this.db.state.push?.subscriptions ?? []).some((s) => ids.has(s.userId));
  }

  /**
   * Adds (or refreshes) the device of a person; the oldest ones leave past MAX_SUBSCRIPTIONS.
   * `lang`: the language of the person ('fr' or 'en', langOf(req)): the notifications are
   * shown by the device, outside the page, so they are translated here, when sent.
   */
  async subscribe(userId, subscription, device = '', lang = 'fr') {
    await this.keys();
    await this.db.update((state) => {
      const others = (state.push.subscriptions ?? []).filter((s) => s.endpoint !== subscription.endpoint);
      const mine = others.filter((s) => s.userId === userId).slice(-(MAX_SUBSCRIPTIONS - 1));
      state.push.subscriptions = [
        ...others.filter((s) => s.userId !== userId),
        ...mine,
        { ...subscription, userId, device: short(device).slice(0, 80), lang: lang === 'en' ? 'en' : 'fr', createdAt: new Date().toISOString() },
      ];
    });
  }

  /** Removes a device (of this person only, unless `userId` is null: gone for the push service). */
  async unsubscribe(userId, endpoint) {
    if (!(this.db.state.push?.subscriptions ?? []).some((s) => s.endpoint === endpoint && (userId === null || s.userId === userId))) return false;
    await this.db.update((state) => {
      state.push.subscriptions = (state.push?.subscriptions ?? []).filter((s) => !(s.endpoint === endpoint && (userId === null || s.userId === userId)));
    });
    return true;
  }

  /** One message to one device. Returns 'ok' or 'gone' (subscription over); throws otherwise. */
  async send(subscription, message) {
    if (!isPushEndpoint(subscription.endpoint)) throw new Error('adresse de notification refusée');
    const keys = await this.keys();
    const body = encryptPayload(subscription, JSON.stringify(message));
    let response;
    try {
      response = await this.fetch(subscription.endpoint, {
        method: 'POST',
        headers: {
          authorization: vapidHeader(subscription.endpoint, keys, this.subject),
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: String(TTL_SECONDS),
          urgency: 'normal',
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      throw new Error(`service de notification injoignable (${err.name === 'TimeoutError' ? 'délai dépassé' : err.cause?.code || err.message})`);
    }
    if (response.status === 404 || response.status === 410) return 'gone';
    if (!response.ok) throw new Error(`le service de notification a répondu ${response.status}`);
    return 'ok';
  }

  /**
   * A notification to every device of `userIds`: { title, body, url (page of the app), tag }.
   * Title and body are French texts of the server (msg()): each device gets them in the
   * language of its subscription (French for the subscriptions made before it was kept).
   * Never throws; returns how many devices got it. The devices whose subscription is over are removed.
   */
  async notify(userIds, { title, body, url = '', tag = '' }) {
    const ids = new Set(userIds ?? []);
    const targets = (this.db.state.push?.subscriptions ?? []).filter((s) => ids.has(s.userId));
    let delivered = 0;
    for (const subscription of targets) {
      try {
        const lang = subscription.lang ?? 'fr';
        const result = await this.send(subscription, {
          title: short(translate(lang, String(title ?? ''))),
          body: short(translate(lang, String(body ?? ''))),
          url: String(url).slice(0, 300),
          tag: String(tag).slice(0, 100),
        });
        if (result === 'gone') await this.unsubscribe(null, subscription.endpoint);
        else {
          delivered += 1;
          this.sent += 1;
        }
      } catch (err) {
        this.failed += 1;
        log.warn(msg('Notification non envoyée ({title}) : {error}', { title, error: err.message }));
      }
    }
    return delivered;
  }
}
