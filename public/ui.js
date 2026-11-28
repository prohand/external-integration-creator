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
      ...(method !== 'GET' ? { 'x-requested-with': 'integration-creator' } : {}),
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
  view.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
}

export function errorBox(message) {
  return h('div', { class: 'alert alert-error', role: 'alert' }, message);
}

export function loading(text = 'Chargement…') {
  return h('p', { class: 'muted loading' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), text);
}

/** Page header: optional back link, title with badges, intro text. */
export function pageHead({ title, back, badges, intro, meta } = {}) {
  return h(
    'header',
    { class: 'page-head' },
    back ? h('a', { class: 'back-link', href: back.href }, h('span', { 'aria-hidden': 'true' }, '←'), back.label) : null,
    h('div', { class: 'page-title' }, h('h1', {}, title), badges ?? null),
    meta ? h('p', { class: 'page-meta' }, meta) : null,
    intro ? h('p', { class: 'page-intro' }, intro) : null,
  );
}

/** Row of small summary tiles: [{ label, value, tone: 'ok' | 'warn' | 'error' | undefined }]. */
export function statTiles(items) {
  return h(
    'dl',
    { class: 'stat-tiles' },
    items.filter(Boolean).map(({ label, value, tone }) =>
      h('div', { class: `stat-tile${tone ? ` stat-${tone}` : ''}` }, h('dt', {}, label), h('dd', {}, value)),
    ),
  );
}

// Line icons (24×24, stroke = currentColor). Fixed strings written here, never outside input.
const ICONS = {
  key: '<path d="m21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
  flask:
    '<path d="M10 2v7.5a2 2 0 0 1-.2.9L4.7 20.5a1 1 0 0 0 .9 1.5h12.8a1 1 0 0 0 .9-1.5l-5.1-10.1a2 2 0 0 1-.2-.9V2"/><path d="M8.5 2h7M7 16h10"/>',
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

export function field(label, control, { hint, error } = {}) {
  return h(
    'label',
    { class: 'field' },
    h('span', { class: 'field-label' }, label),
    control,
    hint ? h('span', { class: 'muted small' }, hint) : null,
    error,
  );
}

