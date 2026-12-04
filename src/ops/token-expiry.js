// -----------------------------------------------------------------------------
// End of the tokens: said a few days before, so that nobody learns it when
// Claude stops or a launch fails.
//   - GitHub: the date GitHub gives in its answers (a token without end date
//     gives none);
//   - Claude: a « claude setup-token » lasts one year from the day it was made,
//     taken here as the day it was saved in the app.
// -----------------------------------------------------------------------------

import { msg, msgn } from '../i18n.js';

export const WARN_DAYS = 7;
export const CLAUDE_TOKEN_DAYS = 365;
const DAY_MS = 24 * 3600_000;

/** End (ms) of a Claude token saved at `savedAt` (ISO), or null when the date is not known. */
export function claudeTokenEnd(savedAt) {
  const at = Date.parse(savedAt ?? '');
  return Number.isFinite(at) ? at + CLAUDE_TOKEN_DAYS * DAY_MS : null;
}

/** { expiresAt (ISO), days (whole days left, negative once over), soon } or null. */
export function expiryView(endMs, now = Date.now()) {
  if (!endMs) return null;
  const days = Math.floor((endMs - now) / DAY_MS);
  return { expiresAt: new Date(endMs).toISOString(), days, soon: days < WARN_DAYS };
}

/** « expire dans 3 jours (le 05/12/2026) », « expire aujourd’hui », « a expiré le … ». */
export function expiryText(view) {
  const day = new Date(view.expiresAt).toLocaleDateString('fr-FR');
  if (new Date(view.expiresAt).getTime() <= Date.now()) return msg('a expiré le {day}', { day });
  if (view.days < 1) return msg('expire aujourd’hui ({time})', { time: new Date(view.expiresAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) });
  // days >= 1 here: 1 singular, more plural (as msgn).
  return msgn(view.days, 'expire dans {n} jour (le {day})', 'expire dans {n} jours (le {day})', { day });
}
