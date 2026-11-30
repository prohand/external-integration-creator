// -----------------------------------------------------------------------------
// Shared browser helpers: DOM builder, API calls, small view helpers.
// Every text coming from outside is inserted with textContent (see `h()`),
// never with innerHTML.
// -----------------------------------------------------------------------------

/** Called when the API answers 401 (session expired): shows the login page. */
let onLoggedOut = () => {};
export function setLoggedOutHandler(fn) {
  onLoggedOut = fn;
}

/** Builds an element. Strings and numbers become text nodes. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'href') el.setAttribute('href', safeHref(value));
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** Only http(s) links and in-app hashes are allowed. */
export function safeHref(value) {
  const s = String(value);
  if (s.startsWith('#')) return s;
  try {
    const url = new URL(s, document.baseURI);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '#';
  } catch {
    return '#';
  }
}

export function extLink(href, label) {
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, label);
}

export async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`api/${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(method !== 'GET' ? { 'x-requested-with': 'integration-studio' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && data.details?.login) onLoggedOut();
  if (!response.ok) {
    const error = new Error(data.error || `Erreur ${response.status}`);
    error.details = data.details;
    throw error;
  }
  return data;
}

export function formatDate(iso) {
  return new Date(iso).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
}

export function setView(...children) {
  const view = document.getElementById('view');
  view.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
}

export function errorBox(message) {
  return h('div', { class: 'alert alert-error', role: 'alert' }, message);
}

export function loading(text = 'Chargement…') {
  return h('p', { class: 'muted loading' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), text);
}

/** Page header: optional back link, title with badges, intro text. */
export function pageHead({ title, back, badges, intro, meta, actions } = {}) {
  return h(
    'header',
    { class: 'page-head' },
    back ? h('a', { class: 'back-link', href: back.href }, h('span', { 'aria-hidden': 'true' }, '←'), back.label) : null,
    h('div', { class: 'page-title' }, h('h1', {}, title), badges ?? null, actions ? h('div', { class: 'page-actions' }, actions) : null),
    meta ? h('p', { class: 'page-meta' }, meta) : null,
    intro ? h('p', { class: 'page-intro', title: 'Toucher pour tout lire', onclick: (e) => e.currentTarget.classList.toggle('is-open') }, intro) : null,
  );
}

/** Row of small summary tiles: [{ label, value, tone: 'ok' | 'warn' | 'error' | undefined }]. */
export function statTiles(items) {
  return h(
    'dl',
    { class: 'stat-tiles' },
    items.filter(Boolean).map(({ label, value, tone, hint }) =>
      h('div', { class: `stat-tile${tone ? ` stat-${tone}` : ''}` }, h('dt', {}, label), h('dd', {}, value), hint ? h('p', { class: 'stat-hint' }, hint) : null),
    ),
  );
}

// Line icons (24×24, stroke = currentColor). Fixed strings written here, never outside input.
const ICONS = {
  key: '<path d="m21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
  flask:
    '<path d="M10 2v7.5a2 2 0 0 1-.2.9L4.7 20.5a1 1 0 0 0 .9 1.5h12.8a1 1 0 0 0 .9-1.5l-5.1-10.1a2 2 0 0 1-.2-.9V2"/><path d="M8.5 2h7M7 16h10"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  download: '<path d="M12 3v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  inbox:
    '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
};

/** An inline SVG icon from ICONS. */
export function icon(name, size = 16) {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" ` +
    `stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] ?? ''}</svg>`;
  const el = document.importNode(new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement, true);
  el.setAttribute('aria-hidden', 'true');
  el.classList.add('icon');
  return el;
}

/** Friendly block for a page or tab with nothing to show. */
export function emptyState(iconName, title, ...text) {
  return h(
    'div',
    { class: 'empty-state' },
    h('span', { class: 'empty-icon' }, icon(iconName, 22)),
    h('p', { class: 'empty-title' }, title),
    text.length ? h('p', { class: 'muted' }, text) : null,
  );
}

/** A long help text: its first sentence, « en savoir plus » shows the rest. */
export function hintText(text) {
  if (typeof text !== 'string' || text.length <= 160) return h('span', { class: 'muted small' }, text);
  const cut = text.search(/[.:;] /);
  if (cut < 20 || cut > 180) return h('span', { class: 'muted small' }, text);
  const rest = h('span', { class: 'hint-rest', hidden: true }, text.slice(cut + 1));
  const more = h(
    'button',
    {
      class: 'link-more',
      type: 'button',
      onclick: (e) => {
        e.preventDefault();
        rest.hidden = !rest.hidden;
        more.textContent = rest.hidden ? 'en savoir plus' : 'moins';
      },
    },
    'en savoir plus',
  );
  return h('span', { class: 'muted small' }, text.slice(0, cut + 1), rest, ' ', more);
}

export function field(label, control, { hint, error } = {}) {
  return h(
    'label',
    { class: 'field' },
    h('span', { class: 'field-label' }, label),
    control,
    hint ? hintText(hint) : null,
    error,
  );
}


// --- notifications and confirmations (instead of alert() and confirm()) -------------

function toastHost() {
  let host = document.getElementById('toasts');
  if (!host) {
    host = h('div', { id: 'toasts', class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(host);
  }
  return host;
}

/** Lines of a message: one line, or a list when it has several (« ✓ X : … »). */
function messageBody(message) {
  const lines = String(message ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 1) return h('p', { class: 'toast-text' }, lines[0] ?? '');
  // Paragraphs (a question with its details), or a list of results (« ✓ … », « ✗ … »).
  if (!lines.some((l) => /^[✓✗•–]/.test(l))) return h('div', { class: 'toast-paras' }, lines.map((l) => h('p', { class: 'toast-text' }, l)));
  return h('ul', { class: 'toast-list' }, lines.map((l) => {
    const mark = /^([✓✗•–])\s*/.exec(l);
    const tone = mark?.[1] === '✓' ? 'ok' : mark?.[1] === '✗' ? 'error' : '';
    return h('li', { class: tone ? `is-${tone}` : '' }, mark ? h('span', { class: 'toast-mark', 'aria-hidden': 'true' }, mark[1]) : null, mark ? l.slice(mark[0].length) : l);
  }));
}

/**
 * A notification in the corner of the page; closes by itself (errors and long
 * messages stay longer). tone: 'info' | 'ok' | 'warn' | 'error'.
 */
export function notify(message, { tone = 'info', title } = {}) {
  const close = () => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 200);
  };
  const lines = String(message ?? '').split('\n').length;
  const el = h(
    'div',
    { class: `toast toast-${tone}`, role: tone === 'error' ? 'alert' : 'status' },
    h('div', { class: 'toast-body' }, title ? h('p', { class: 'toast-title' }, title) : null, messageBody(message)),
    h('button', { class: 'toast-close', type: 'button', 'aria-label': 'Fermer', onclick: close }, '×'),
  );
  toastHost().append(el);
  const ms = tone === 'error' ? 12_000 : lines > 2 ? 15_000 : 5_000;
  let timer = setTimeout(close, ms);
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', () => {
    timer = setTimeout(close, 4000);
  });
  return el;
}

/** An error notification. */
export const notifyError = (message) => notify(message, { tone: 'error' });

/**
 * Confirmation in the page (instead of confirm()). Resolves true or false.
 * danger: red confirm button (deletion…).
 */
export function ask(message, { ok = 'Confirmer', cancel = 'Annuler', danger = false, title } = {}) {
  return new Promise((resolve) => {
    const dialog = h(
      'dialog',
      { class: 'dialog' },
      h(
        'form',
        { method: 'dialog' },
        title ? h('h2', { class: 'dialog-title' }, title) : null,
        messageBody(message),
        h(
          'div',
          { class: 'dialog-actions' },
          h('button', { class: 'button', value: 'cancel' }, cancel),
          h('button', { class: `button ${danger ? 'button-danger' : 'button-primary'}`, value: 'ok', autofocus: true }, ok),
        ),
      ),
    );
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok');
      dialog.remove();
    });
    document.body.append(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else resolve(window.confirm(message)); // very old browsers
  });
}
