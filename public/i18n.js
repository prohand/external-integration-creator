// -----------------------------------------------------------------------------
// Interface languages: French (the texts written in the code) and English.
//
// - `t('Texte en français')` gives the text in the language of the page; the
//   English text comes from locales/en.js, the French text is the key itself.
// - `t('Bonjour {name}', { name })`: {…} are filled after the translation.
// - `tn(n, '{n} intégration', '{n} intégrations')`: singular or plural, by the
//   rule of the language (French: 0 and 1 are singular; English: only 1).
// - The language is read once, when the page loads: changing it reloads the page.
//   Choice kept in this browser; by default, the browser's (French → fr, else en).
// - `npm run i18n` checks that every text has its English version.
// -----------------------------------------------------------------------------

import EN, { SERVER } from './locales/en.js';
import { fill, makeTranslator } from './i18n-core.js';

const LANGS = ['fr', 'en'];
const PREF = 'eic:lang';

function savedLang() {
  try {
    const value = localStorage.getItem(PREF);
    return LANGS.includes(value) ? value : null;
  } catch {
    return null;
  }
}

function browserLang() {
  const wanted = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const tag of wanted) {
    const base = String(tag ?? '').toLowerCase().split('-')[0];
    if (LANGS.includes(base)) return base;
  }
  return 'en';
}

export const lang = savedLang() ?? browserLang();

// Told to the server too (cookie): for what it sends outside the page (push notifications).
try {
  document.cookie = `eic_lang=${lang}; path=/; max-age=31536000; samesite=lax`;
} catch {
  /* no cookies: French by default on the server side */
}

/** For toLocaleString(), localeCompare(), Intl.* */
export const locale = lang === 'fr' ? 'fr-FR' : 'en-GB';

const english = makeTranslator(EN, SERVER);

/** The text in the language of the page. */
export function t(text, vars) {
  return lang === 'en' ? english.text(text, vars) : fill(text, vars);
}

/**
 * A text written by the server (an error, a step, a log line, a note…), already
 * filled in French: translated when it matches a known text (see i18n-core.js),
 * else shown as it is. Values that are not text come back unchanged.
 */
export function ts(text) {
  return lang === 'en' ? english.filled(text) : text;
}

/**
 * A translated text with elements inside (links, <strong>…): the {name} parts are
 * replaced by the given values, kept as they are. Gives an array for h().
 *   tParts('Ouvrez {link} pour continuer.', { link: extLink(url, t('la page')) })
 */
export function tParts(text, vars = {}) {
  const shown = lang === 'en' ? english.text(text) : text;
  return shown.split(/(\{\w+\})/).filter(Boolean).map((part) => {
    const name = /^\{(\w+)\}$/.exec(part)?.[1];
    return name && Object.hasOwn(vars, name) ? vars[name] : part;
  });
}

/** Singular or plural by `n` ({n} is filled with it). */
export function tn(n, one, many, vars) {
  const single = lang === 'fr' ? Math.abs(n) < 2 : n === 1;
  return t(single ? one : many, { n, ...vars });
}

/** Changes the language of the interface (the page is loaded again). */
export function setLang(value) {
  if (!LANGS.includes(value) || value === lang) return;
  try {
    localStorage.setItem(PREF, value);
  } catch {
    /* private window: chosen for this load only */
  }
  location.reload();
}

/** The FR / EN button of the top bar: it offers the other language. */
export function setupLangSwitch() {
  const button = document.getElementById('lang-switch');
  if (!button) return;
  const other = lang === 'fr' ? 'en' : 'fr';
  button.textContent = other.toUpperCase();
  button.lang = other;
  button.title = other === 'fr' ? 'Afficher en français' : 'Show in English';
  button.setAttribute('aria-label', button.title);
  button.hidden = false;
  button.addEventListener('click', () => setLang(other));
}

/**
 * Translates the fixed texts of index.html: elements marked `data-i18n` get
 * their text and their title / aria-label / alt attributes translated.
 */
export function translatePage(root = document) {
  document.documentElement.lang = lang;
  for (const el of root.querySelectorAll('[data-i18n]')) {
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        const lead = node.textContent.match(/^\s*/)[0];
        const tail = node.textContent.match(/\s*$/)[0];
        node.textContent = lead + t(node.textContent.trim()) + tail;
      }
    }
    for (const name of ['title', 'aria-label', 'alt']) {
      const value = el.getAttribute(name);
      if (value) el.setAttribute(name, t(value));
    }
  }
}
