// -----------------------------------------------------------------------------
// Claude token: generated and tested on the server.
// One part of the application: see ../app.js, which installs the parts in order
// on the shared `app` object.
// -----------------------------------------------------------------------------

import { registerSecret } from '../log.js';
import { ClaudeTokenGenerator } from '../claude-setup.js';
import { ClaudeTokenTester } from '../claude-check.js';
import { ApiError } from '../web.js';
import { msg } from '../i18n.js';

/** @param {object} app - what the parts share (see ../app.js) */
export function installClaudeTokens(app) {
  const { auth, claudeSteps, config, db, router } = app;

  // --- "Générer mon jeton": `claude setup-token` run on the server ---------------
  const claudeSetup = new ClaudeTokenGenerator({
    dataDir: config.dataDir,
    steps: claudeSteps,
    onToken: async (job, token) => {
      registerSecret(token);
      if (job.target === 'shared') {
        await db.update((s) => {
          s.secrets.claudeToken = token;
          s.settings.claudeTokenAt = new Date().toISOString();
        });
      } else {
        await auth.updateUser(job.ownerId, (u) => {
          u.claudeToken = token;
          u.claudeTokenAt = new Date().toISOString();
        });
      }
      // Awaited: the generation is « done » only once the journal says so.
      await auth.audit(job.target === 'shared' ? msg('Jeton Claude généré (Réglages)') : msg('Jeton Claude personnel généré'), {
        actor: job.username,
      });
    },
  });

  /** personal: my own token (accounts on); shared: the token of Réglages (accounts off only). */
  function setupTarget(who, target) {
    const t = target === 'shared' ? 'shared' : 'personal';
    if (t === 'shared' && who.user.role !== 'admin') throw new ApiError(403, msg('Réservé aux administrateurs.'));
    if (t === 'shared' && !config.noPassword) {
      throw new ApiError(409, msg('Plus de jeton Claude commun : chaque personne génère le sien dans « Mon compte → Claude ».'));
    }
    if (t === 'personal' && who.virtual) {
      throw new ApiError(409, msg('Comptes désactivés (NO_PASSWORD=true) : générez le jeton depuis Réglages.'));
    }
    return t;
  }

  const setupCall = (fn) => {
    try {
      return fn();
    } catch (err) {
      throw new ApiError(err.status ?? 500, err.message);
    }
  };

  // Generation and test both download Claude Code: one at a time (memory).
  const notTesting = () => {
    if (claudeCheck.active()) throw new ApiError(409, msg('Un test de jeton est en cours : réessayez dans une minute.'));
  };

  router.get('/api/claude-token/generate', ({ auth: who }) => claudeSetup.status(who.user.id));
  router.post('/api/claude-token/generate', ({ auth: who, body }) => {
    const target = setupTarget(who, body?.target);
    notTesting();
    return setupCall(() => claudeSetup.start({ ownerId: who.user.id, username: who.user.username, target }));
  });
  router.post('/api/claude-token/generate/code', ({ auth: who, body }) =>
    setupCall(() => claudeSetup.submitCode(who.user.id, body?.code)),
  );
  router.post('/api/claude-token/generate/cancel', ({ auth: who }) => claudeSetup.cancel(who.user.id));

  // --- "Tester le jeton Claude": `claude -p` run on the server with the saved token ---
  const claudeCheck = new ClaudeTokenTester({ dataDir: config.dataDir, steps: claudeSteps });

  router.get('/api/claude-token/test', ({ auth: who }) => claudeCheck.status(who.user.id));
  router.post('/api/claude-token/test', async ({ auth: who, body }) => {
    const target = setupTarget(who, body?.target);
    const token = target === 'shared' ? db.state.secrets?.claudeToken : auth.findUser(who.user.id)?.claudeToken;
    if (!token) {
      throw new ApiError(400, target === 'shared' ? msg('Aucun jeton Claude à tester.') : msg('Aucun jeton Claude personnel à tester.'));
    }
    if (claudeSetup.active()) throw new ApiError(409, msg('Une génération de jeton est en cours : réessayez dans quelques minutes.'));
    await auth.audit(target === 'shared' ? msg('Jeton Claude testé (Réglages)') : msg('Jeton Claude personnel testé'), { actor: who.user.username });
    const model = db.state.settings?.claudeModel || '';
    return setupCall(() => claudeCheck.start({ ownerId: who.user.id, username: who.user.username, target, token, model }));
  });
  router.post('/api/claude-token/test/cancel', ({ auth: who }) => claudeCheck.cancel(who.user.id));

  Object.assign(app, { claudeCheck, claudeSetup });
}
