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

export default {
  ...core,
  ...auth,
  ...dashboard,
  ...mine,
  ...mineList,
  ...settings,
  ...dev,
};
