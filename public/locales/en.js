// -----------------------------------------------------------------------------
// English texts of the interface. Key: the French text written in the code
// (see i18n.js); value: its English version. One file per part of the app
// (the same text may be in two files: same English text expected).
// `npm run i18n` lists the missing and unused texts.
// -----------------------------------------------------------------------------

import core from './en/core.js';
import auth from './en/auth.js';
import dashboard from './en/dashboard.js';
import mine from './en/mine.js';
import mineList from './en/mine-list.js';
import settings from './en/settings.js';
import dev from './en/dev.js';
// Texts written by the server (msg() in src/), translated when shown (ts()).
import serverAuth from './en/server-auth.js';
import serverLaunch from './en/server-launch.js';
import serverLive from './en/server-live.js';
import serverApp from './en/server-app.js';
import serverCore from './en/server-core.js';
import serverLogs from './en/server-logs.js';
// Texts written on GitHub when Réglages → « Langue des textes publiés sur GitHub » is English (inLang()).
import github from './en/github.js';
import githubApp from './en/github-app.js';

/** The texts of the server only: the ones ts() looks for by their shape (see i18n-core.js). */
export const SERVER = {
  ...serverAuth,
  ...serverLaunch,
  ...serverLive,
  ...serverApp,
  ...serverCore,
  ...serverLogs,
};

export default {
  ...core,
  ...auth,
  ...dashboard,
  ...mine,
  ...mineList,
  ...settings,
  ...dev,
  ...serverAuth,
  ...serverLaunch,
  ...serverLive,
  ...serverApp,
  ...serverCore,
  ...serverLogs,
  ...github,
  ...githubApp,
};
