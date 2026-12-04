// -----------------------------------------------------------------------------
// Texts the server writes for the interface (errors, steps, logs shown in the
// app, notes…). They stay written in French (the logs, the tests and the data
// already kept read the same); the browser translates them when it shows them
// (ts() in public/i18n.js), by matching them against public/locales/en/….
//
//   msg('Dépôt {repo} créé', { repo })            → « Dépôt gladys-x créé »
//   msgn(n, '{n} dépôt importé', '{n} dépôts importés')
//
// msg() only marks the text for `npm run i18n` (which checks it has its English
// version) and fills it. Console logs (log.js) and texts posted on GitHub or the
// forum do NOT go through it.
// -----------------------------------------------------------------------------

import EN, { SERVER } from '../public/locales/en.js';
import { fill, makeTranslator } from '../public/i18n-core.js';

export const msg = (text, vars) => fill(text, vars);

/** French rule: 0 and 1 are singular. {n} is filled with n. */
export const msgn = (n, one, many, vars) => fill(Math.abs(n) < 2 ? one : many, { n, ...vars });

let english = null;

/** A filled French text in `lang` (push notifications: written by the server). */
export function translate(lang, text) {
  if (lang !== 'en') return text;
  english ??= makeTranslator(EN, SERVER);
  return english.filled(text);
}

/** Language of the person who sends this request (cookie set by the page): 'fr' or 'en'. */
export function langOf(req) {
  const m = /(?:^|;\s*)eic_lang=(fr|en)(?:;|$)/.exec(String(req?.headers?.cookie ?? ''));
  return m ? m[1] : 'fr';
}
