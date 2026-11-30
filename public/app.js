// -----------------------------------------------------------------------------
// External Integration Studio — browser side. Plain JavaScript, no build step.
// Every text coming from the tracker, the forum or GitHub is inserted with
// textContent (see `h()`), never with innerHTML.
// -----------------------------------------------------------------------------

import { api, errorBox, setView } from './ui.js';
import { authStart, currentUser, showAccount, showUsers } from './auth.js';
import { readPref, state, writePref } from './views/shared.js';
import { showDashboard } from './views/dashboard.js';
import { showLaunch } from './views/launch.js';
import { closeStream, showFollow } from './views/dev.js';
import { showBatch } from './views/batch.js';
import { loadThreads, showThreads } from './views/threads.js';
import { showMine } from './views/mine.js';
import { showSettings } from './views/settings.js';
import { loadServices } from './views/services.js';
import { setupQuota } from './views/quota.js';

/** Left menu (computer): folded to its icons, or open. Remembered in this browser. */
function setupNavFold() {
  const button = document.getElementById('nav-fold');
  if (!button) return;
  const apply = (folded) => {
    document.body.classList.toggle('nav-folded', folded);
    const label = folded ? 'Déplier le menu' : 'Replier le menu';
    button.setAttribute('aria-expanded', String(!folded));
    button.setAttribute('aria-label', label);
    button.title = label;
  };
  apply(readPref('navFolded') === '1');
  button.addEventListener('click', () => {
    const folded = !document.body.classList.contains('nav-folded');
    apply(folded);
    writePref('navFolded', folded ? '1' : '0');
  });
}
setupNavFold();

// --- router --------------------------------------------------------------------

function route() {
  if (!currentUser()) return undefined;
  const hash = location.hash.replace(/^#\/?/, '');
  const [page, ...rest] = hash.split('/');
  const nav = {
    '': 'dashboard',
    lancer: 'dashboard',
    'mes-integrations': 'mine',
    issues: 'threads',
    suivi: 'mine',
    lot: 'mine',
    reglages: 'settings',
    compte: 'account',
    utilisateurs: 'users',
  }[page];
  document.querySelectorAll('[data-nav]').forEach((a) => {
    a.toggleAttribute('aria-current', a.dataset.nav === nav);
  });
  // Phones: the tabs are at the bottom, the top bar says which page this is.
  const pageName = document.getElementById('page-name');
  if (pageName) {
    pageName.textContent = { account: 'Mon compte' }[nav]
      ?? document.querySelector(`[data-nav="${nav}"] .nav-label`)?.textContent ?? '';
  }
  // Phones: the tabs scroll sideways; keep the current one in view.
  const current = document.querySelector('.nav [aria-current]');
  const bar = current?.parentElement;
  if (bar && bar.scrollWidth > bar.clientWidth) {
    bar.scrollLeft = current.offsetLeft - (bar.clientWidth - current.offsetWidth) / 2;
  }
  if (page !== 'suivi') closeStream();
  if (page === 'lancer') return showLaunch(decodeURIComponent(rest.join('/')));
  if (page === 'suivi') return showFollow(decodeURIComponent(rest[0] ?? ''), rest[1]);
  if (page === 'mes-integrations') return showMine();
  if (page === 'issues') return showThreads();
  if (page === 'lot') return showBatch(decodeURIComponent(rest[0] ?? ''));
  if (page === 'reglages') return showSettings();
  if (page === 'compte') return showAccount();
  if (page === 'utilisateurs') return showUsers();
  return showDashboard();
}

let routing = false;
let quotaReady = false;

/** Called once the user is logged in (and again after each new login). */
async function onLoggedIn() {
  try {
    state.status = await api('status');
    state.dashboard = null;
    document.getElementById('mode').hidden = !state.status.dryRun;
    document.body.classList.toggle('dry-run', Boolean(state.status.dryRun));
  } catch (err) {
    setView(errorBox(err.message));
    return;
  }
  if (!routing) {
    window.addEventListener('hashchange', route);
    routing = true;
  }
  route();
  if (state.status.githubTokenSet) loadThreads().catch(() => {}); // the counter of the menu
  loadServices(); // state of GitHub and Claude, in the menu
  if (!quotaReady) {
    quotaReady = true;
    setupQuota(); // GitHub quotas, in the menu (top bar on phones)
  }
}

authStart(onLoggedIn);
