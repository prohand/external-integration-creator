import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORM, startWorld } from './world.js';
import { releaseBatchMessage } from '../src/launch/texts.js';
import { callsLastHour } from '../src/github.js';
import { pollDelay } from '../src/publish/steps.js';

const REPO = 'alice/gladys-oral-b';
const stepsOf = (body) => Object.fromEntries(body.publish.stepList.map((s) => [s.id, s]));
const summary = (body) => JSON.stringify(body.publish.stepList.map((s) => [s.id, s.status, s.message]));

/** A real launch, then some development merged on main. */
async function launchedAndDeveloped(world) {
  const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
  await world.settle(body.id);
  world.github.commitTo(REPO, 'main', { 'src/oralb.js': 'export {}\n' }, 'Add Oral-B client (#2)');
  return body.id;
}

test('Publier: store check, release, public image, official topic, then the store', async () => {
  const world = await startWorld();
  world.ghcr.public.add(REPO);
  try {
    const id = await launchedAndDeveloped(world);
    const { status, body } = await world.call('POST', `launches/${id}/publish`);
    assert.equal(status, 200, JSON.stringify(body));
    const done = await world.settlePublish(id);
    const steps = stepsOf(done);
    for (const step of ['pub-ready', 'pub-store-check', 'pub-release', 'pub-image', 'pub-topic', 'pub-forum']) {
      assert.equal(steps[step].status, 'done', `${step}: ${steps[step].message}`);
    }
    assert.match(steps['pub-store-check'].message, /réussi \(1 avertissement/);
    assert.match(steps['pub-release'].message, /Version 1\.1\.0 publiée \(image ghcr\.io\/alice\/gladys-oral-b:1\.1\.0\)/);
    assert.match(steps['pub-image'].message, /se télécharge sans compte/);

    const repo = world.github.repos.get(REPO);
    assert.deepEqual(repo.dispatches.map((d) => [d.workflow, d.ref, d.inputs?.['release-type']]), [
      ['store-check.yml', 'main', undefined],
      ['release.yml', 'main', 'minor'],
    ]);
    assert.ok(repo.topics.includes('gladys-assistant-integration'));
    assert.ok(!repo.topics.includes('gladys-integration-wip'));
    assert.equal(done.release.version, '1.1.0');
    assert.equal(done.links.release, 'https://github.com/alice/gladys-oral-b/releases/tag/v1.1.0');

    // Not indexed yet: a warning, "Relancer" later checks again.
    assert.equal(steps['pub-indexer'].status, 'warning');
    assert.match(steps['pub-indexer'].message, /Pas encore dans le store/);
    assert.equal(done.publish.status, 'warning');
    world.store.integrations = [
      { store_slug: REPO, repo_url: `https://github.com/${REPO}`, manifest: { name: 'Oral-B', version: '1.1.0' } },
    ];
    world.app.cache.clear();
    await world.call('POST', `launches/${id}/publish/pub-indexer/retry`);
    const indexed = await world.settlePublish(id);
    assert.match(stepsOf(indexed)['pub-indexer'].message, /Visible dans le store en 1\.1\.0/);
    assert.equal(indexed.publish.status, 'done');

    // The release waits in the "sorties" forum batch.
    const batch = (await world.call('GET', 'forum/batch')).body;
    assert.deepEqual(batch.release.pending.map((p) => p.displayName), ['Oral-B']);
    assert.equal(
      batch.release.message,
      '**Oral-B** est sortie en v1.1.0 🎉\n\nBrosses à dents Oral-B : état, mode et durée du brossage.\n\n' +
        '- Pour l’installer : dans Gladys, **Intégrations** → store des intégrations externes → **Oral-B**\n' +
        '- Code et documentation : [dépôt GitHub](https://github.com/alice/gladys-oral-b)\n\nLes retours sont les bienvenus !\n',
    );
    assert.match(batch.release.message, /https:\/\/github\.com\/alice\/gladys-oral-b/);
  } finally {
    await world.close();
  }
});

test('nothing developed yet, or an open PR: nothing is published', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    await world.settle(body.id);
    await world.call('POST', `launches/${body.id}/publish`);
    let done = await world.settlePublish(body.id);
    assert.equal(stepsOf(done)['pub-ready'].status, 'error');
    assert.match(stepsOf(done)['pub-ready'].message, /code de démonstration du modèle/);
    assert.equal(world.github.repos.get(REPO).dispatches.length, 0);

    world.github.pushBranch(REPO, 'claude/issue-1-x', ['Work'], []);
    await world.call('POST', `launches/${body.id}/dev/pr`);
    world.github.commitTo(REPO, 'main', { a: 'b' });
    await world.call('POST', `launches/${body.id}/publish/pub-ready/retry`);
    done = await world.settlePublish(body.id);
    // « Tout automatique » (default): not merged without a green CI, and it says so.
    assert.match(stepsOf(done)['pub-ready'].message, /pull request #2 n’est pas encore fusionnable : aucune vérification \(CI\) n’a encore tourné/);
    await world.call('PUT', 'settings', { autoPublish: 'off' });
    await world.call('POST', `launches/${body.id}/publish/pub-ready/retry`);
    done = await world.settlePublish(body.id);
    assert.match(stepsOf(done)['pub-ready'].message, /pull request #2 n’est pas fusionnée : fusionnez-la d’abord/);
  } finally {
    await world.close();
  }
});

test('store check errors are listed, and nothing is released', async () => {
  const world = await startWorld();
  world.ghcr.public.add(REPO);
  world.github.storeCheck = {
    conclusion: 'failure',
    log: '2026-01-01T00:00:00Z   [error] cover_image: download failed (HTTP 404)\n2026-01-01T00:00:01Z   [error] docs/en.md: too short\n',
  };
  try {
    const id = await launchedAndDeveloped(world);
    await world.call('POST', `launches/${id}/publish`);
    let done = await world.settlePublish(id);
    const check = stepsOf(done)['pub-store-check'];
    assert.equal(check.status, 'error');
    assert.equal(check.message, 'Le store refuserait l’intégration : cover_image: download failed (HTTP 404) ; docs/en.md: too short');
    assert.equal(stepsOf(done)['pub-release'].status, 'todo');

    // Fixed: "Relancer" starts a new check, then goes on.
    world.github.storeCheck = { conclusion: 'success', log: '' };
    await world.call('POST', `launches/${id}/publish/pub-store-check/retry`);
    done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-release'].status, 'done', summary(done));
    assert.equal(world.github.repos.get(REPO).dispatches.filter((d) => d.workflow === 'store-check.yml').length, 2);
  } finally {
    await world.close();
  }
});

test('a private image stops the publication, with the package settings link', async () => {
  const world = await startWorld();
  try {
    const id = await launchedAndDeveloped(world);
    await world.call('POST', `launches/${id}/publish`);
    let done = await world.settlePublish(id);
    const image = stepsOf(done)['pub-image'];
    assert.equal(image.status, 'error');
    assert.match(image.message, /https:\/\/github\.com\/users\/alice\/packages\/container\/gladys-oral-b\/settings/);
    assert.equal(stepsOf(done)['pub-topic'].status, 'todo', 'stopped before the next steps');

    world.ghcr.public.add(REPO);
    await world.call('POST', `launches/${id}/publish/pub-image/retry`);
    done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-topic'].status, 'done');
    assert.match(stepsOf(done)['pub-topic'].message, /déjà présent/, 'set at launch since this version');
  } finally {
    await world.close();
  }
});

test('a failed release is re-run (same version), never bumped twice', async () => {
  const world = await startWorld();
  world.ghcr.public.add(REPO);
  world.github.release = { conclusion: 'failure', bump: 'minor' };
  try {
    const id = await launchedAndDeveloped(world);
    await world.call('POST', `launches/${id}/publish`);
    let done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-release'].status, 'error');
    assert.match(stepsOf(done)['pub-release'].message, /build \/ build → Build and push/);

    await world.call('POST', `launches/${id}/publish/pub-release/retry`);
    done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-release'].status, 'done', summary(done));
    assert.equal(world.github.reruns, 1);
    assert.equal(world.github.repos.get(REPO).dispatches.filter((d) => d.workflow === 'release.yml').length, 1);
    assert.equal(done.release.version, '1.1.0');
  } finally {
    await world.close();
  }
});

test('a release failing before the bump is run again on main, with the fix', async () => {
  const world = await startWorld();
  world.ghcr.public.add(REPO);
  world.github.release = { conclusion: 'failure', bump: 'minor', failBeforeBump: true };
  try {
    const id = await launchedAndDeveloped(world);
    await world.call('POST', `launches/${id}/publish`);
    let done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-release'].status, 'error');

    // The missing script is added on main, then « Relancer ».
    world.github.commitTo(REPO, 'main', { '.github/scripts/changelog-release.mjs': 'export {};\n' }, 'Add script');
    world.github.release = { conclusion: 'success', bump: 'minor' };
    await world.call('POST', `launches/${id}/publish/pub-release/retry`);
    done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-release'].status, 'done', summary(done));
    assert.equal(world.github.reruns ?? 0, 0);
    assert.equal(world.github.repos.get(REPO).dispatches.filter((d) => d.workflow === 'release.yml').length, 2);
    assert.equal(done.release.version, '1.1.0');
  } finally {
    await world.close();
  }
});

test('Publier starts the publication again after an error', async () => {
  const world = await startWorld();
  world.ghcr.public.add(REPO);
  world.github.release = { conclusion: 'failure', bump: 'minor', failBeforeBump: true };
  try {
    const id = await launchedAndDeveloped(world);
    await world.call('POST', `launches/${id}/publish`);
    assert.equal((await world.settlePublish(id)).publish.status, 'error');
    world.github.release = { conclusion: 'success', bump: 'minor' };
    const res = await world.call('POST', `launches/${id}/publish`);
    assert.ok(res.status < 300, JSON.stringify(res.body));
    const done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-release'].status, 'done', summary(done));
    assert.equal(done.release.version, '1.1.0');
  } finally {
    await world.close();
  }
});

test('the indexer refusal reason is shown', async () => {
  const world = await startWorld();
  world.ghcr.public.add(REPO);
  try {
    const id = await launchedAndDeveloped(world);
    world.store.rejected = [
      { store_slug: 'Alice/gladys-oral-b', level: 'error', reason: 'cover_image: too large', checked_at: new Date(Date.now() + 60_000).toISOString() },
    ];
    await world.call('POST', `launches/${id}/publish`);
    const done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-indexer'].message, 'L’indexeur du store refuse l’intégration : cover_image: too large');
  } finally {
    await world.close();
  }
});

test('publishing is refused for simulations and unfinished launches', async () => {
  const world = await startWorld();
  try {
    const { body } = await world.call('POST', 'launches', FORM);
    await world.settle(body.id);
    assert.equal((await world.call('POST', `launches/${body.id}/publish`)).status, 409);
  } finally {
    await world.close();
  }
});

test('the "sorties" message refers to the reservation post', () => {
  const item = (name, version, post) => ({
    displayName: name,
    owner: 'alice',
    repoName: `gladys-${name.toLowerCase()}`,
    description: { fr: `${name} dans Gladys.` },
    release: { version },
    forum: { announced: { postNumber: post, url: `https://forum/t/10385/${post}` } },
  });
  assert.equal(
    releaseBatchMessage([item('Velux', '1.1.0', 554), item('Yale', '1.1.0', 554)]),
    'Les 2 intégrations (réservées au [n° 554](https://forum/t/10385/554)) sont sorties en v1.1.0 🎉\n\n' +
      '- **Velux** : Velux dans Gladys — [dépôt GitHub](https://github.com/alice/gladys-velux)\n' +
      '- **Yale** : Yale dans Gladys — [dépôt GitHub](https://github.com/alice/gladys-yale)\n\n' +
      'Pour les installer : dans Gladys, **Intégrations** → store des intégrations externes.\n\nLes retours sont les bienvenus !\n',
  );
  assert.match(releaseBatchMessage([item('Velux', '1.1.0', 554), item('Yale', '1.2.0', 560)]), /^Les 2 intégrations sont sorties 🎉\n\n- \*\*Velux\*\* v1\.1\.0/);
  // Generic launch descriptions say nothing: left out; Claude's manifest text wins.
  const generic = { ...item('Velux', '1.1.0', 554), description: { fr: 'Intégration Velux pour Gladys Assistant.' } };
  assert.doesNotMatch(releaseBatchMessage([generic]), /pour Gladys Assistant/);
  generic.release = { version: '1.1.0', name: 'Velux Active', description: { fr: 'Volets et fenêtres Velux, en local.' } };
  assert.match(releaseBatchMessage([generic]), /^\*\*Velux Active\*\* est sortie en v1\.1\.0.*\n\nVolets et fenêtres Velux, en local\.\n/);
});

test('an integration already announced in an older version: « mise à jour », with what is new', () => {
  const updated = {
    displayName: 'Texecom',
    owner: 'alice',
    repoName: 'gladys-texecom',
    release: { version: '1.3.0' },
    links: { release: 'https://github.com/alice/gladys-texecom/releases/tag/v1.3.0' },
    featuresRequest: { at: '2026-11-29T02:13:00Z', missing: ['scene_triggers', 'scene_actions', 'widgets'] },
    forum: { announced: { postNumber: 554 }, released: { postNumber: 600, version: '1.2.0', at: '2026-11-20T10:00:00Z' } },
  };
  assert.equal(
    releaseBatchMessage([updated]),
    '**Texecom** : mise à jour en v1.3.0 (avant : v1.2.0) 🔄\n\n' +
      'Nouveautés : déclencheurs de scène, actions de scène et widgets pour les tableaux de bord.\n\n' +
      '- Pour la mettre à jour : dans Gladys, **Intégrations** → **Texecom**\n' +
      '- Détails : [notes de version](https://github.com/alice/gladys-texecom/releases/tag/v1.3.0) · [dépôt GitHub](https://github.com/alice/gladys-texecom)\n\n' +
      'Les retours sont les bienvenus !\n',
  );
  // The CHANGELOG notes of the release win over the request.
  const withNotes = { ...updated, release: { ...updated.release, notes: ['Déclencheur « alarme »', 'Widget du panneau'] } };
  assert.match(releaseBatchMessage([withNotes]), /🔄\n\nNouveautés :\n\n- Déclencheur « alarme »\n- Widget du panneau\n\n- Pour la mettre à jour/);
  assert.match(releaseBatchMessage([withNotes, withNotes]), /: Déclencheur « alarme » ; Widget du panneau —/);
  // A request older than the last announcement is not news.
  assert.doesNotMatch(releaseBatchMessage([{ ...updated, featuresRequest: { ...updated.featuresRequest, at: '2026-11-01T00:00:00Z' } }]), /Nouveautés/);
  const evbox = { ...updated, displayName: 'EVBox', repoName: 'gladys-evbox', featuresRequest: null };
  assert.match(releaseBatchMessage([updated, evbox]), /^Mises à jour de 2 intégrations 🔄\n\n- \*\*Texecom\*\* v1\.3\.0 \(avant : v1\.2\.0\) : déclencheurs/);
  // New ones and updates in the same message: the new ones first.
  const fresh = { displayName: 'Velux', owner: 'alice', repoName: 'gladys-velux', release: { version: '1.0.0' }, forum: { announced: { postNumber: 554, url: 'https://forum/t/10385/554' } } };
  const mixed = releaseBatchMessage([fresh, updated]);
  assert.match(mixed, /^\*\*Velux\*\* est sortie en v1\.0\.0/);
  assert.match(mixed, /\n\nEt une mise à jour 🔄\n\n- \*\*Texecom\*\* v1\.3\.0/);
  assert.match(mixed, /Les retours sont les bienvenus !\n$/);
  assert.equal(mixed.match(/Les retours/g).length, 1);
});

test('automatic mode: « Je prends » before the launch, « sorties » right after the publication', async () => {
  const world = await startWorld({ forumAnnounce: 'auto' });
  world.ghcr.public.add(REPO);
  try {
    await world.connectForum();
    const topic = () => world.forum.posts.filter((p) => p.topic_id === 10385);
    const { body } = await world.call('POST', 'launches', { ...FORM, simulate: false });
    // Announced before the launch runs.
    assert.equal(topic().length, 1);
    assert.match(topic()[0].raw, /^Je prends :\n\n- \*\*Oral-B\*\* : /);
    const launched = await world.settle(body.id);
    assert.equal(launched.status, 'done');
    assert.match(launched.stepList.find((s) => s.id === 'forum').message, /Déjà annoncée/);
    assert.ok(launched.stepList[0].startedAt >= launched.forum.announced.at);

    world.github.commitTo(REPO, 'main', { 'src/oralb.js': 'export {}\n' }, 'Add Oral-B client (#2)');
    await world.call('POST', `launches/${body.id}/publish`);
    const done = await world.settlePublish(body.id);
    assert.match(stepsOf(done)['pub-forum'].message, /posté automatiquement à la fin/);
    // The « sorties » message comes right after the publication.
    const end = Date.now() + 3000;
    while (topic().length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.equal(topic().length, 2);
    assert.match(topic()[1].raw, /^\*\*Oral-B\*\* est sortie en v1\.1\.0 \(réservée au \[n° 1\]\(.+\)\) 🎉/);
    // The app saves the announcement after the forum answered: wait for it too.
    const pending = async () => (await world.call('GET', 'forum/batch')).body.release.pending.length;
    while ((await pending()) > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.equal(await pending(), 0);
  } finally {
    await world.close();
  }
});

test('« tout automatique »: Publier merges Claude’s pull request when its checks are green, explains otherwise', async () => {
  const world = await startWorld();
  world.ghcr.public.add(REPO);
  try {
    const id = await launchedAndDeveloped(world);
    const red = world.github.addPull(REPO, { title: 'Oral-B : première version', author: 'alice', branch: 'claude/issue-1-a', checks: ['success', 'failure'] });
    await world.call('POST', `launches/${id}/publish`);
    let done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-ready'].status, 'error');
    assert.match(stepsOf(done)['pub-ready'].message, /#\d+ n’est pas encore fusionnable : CI en échec \(check-1\)\. Elle sera fusionnée automatiquement/);
    assert.equal(red.state, 'open');

    world.github.repos.get(REPO).checkRuns[red.head.sha] = [{ id: 1, name: 'test', status: 'completed', conclusion: 'success' }];
    await world.call('POST', `launches/${id}/publish/pub-ready/retry`);
    done = await world.settlePublish(id);
    assert.equal(stepsOf(done)['pub-ready'].status, 'done', summary(done));
    assert.equal(red.state, 'closed', 'merged by Publier');
    assert.ok(stepsOf(done)['pub-ready'].log.some((l) => /Pull request #\d+ fusionnée \(CI verte\)/.test(l.message)));
    assert.equal(done.release.version, '1.1.0');
  } finally {
    await world.close();
  }
});

test('GitHub calls of launches and publications are counted apart (Réglages)', async () => {
  const world = await startWorld();
  world.ghcr.public.add(REPO);
  try {
    const count = (source) => callsLastHour().find((c) => c.source === source)?.count ?? 0;
    const before = { launches: count('lancements'), publications: count('publications') };
    const id = await launchedAndDeveloped(world);
    assert.ok(count('lancements') > before.launches, 'launch steps counted under « lancements »');
    await world.call('POST', `launches/${id}/publish`);
    await world.settlePublish(id);
    assert.ok(count('publications') > before.publications, 'publish steps counted under « publications »');
  } finally {
    await world.close();
  }
});

test('waiting for a workflow run: often at first, then less and less', () => {
  assert.equal(pollDelay(10_000, 30_000), 10_000);
  assert.equal(pollDelay(10_000, 2 * 60_000), 30_000);
  assert.equal(pollDelay(10_000, 10 * 60_000), 60_000);
});

test('Réglages: GitHub calls counted since the start of the app (said after a restart)', async () => {
  const world = await startWorld();
  try {
    const status = (await world.call('GET', 'status')).body;
    assert.ok(Array.isArray(status.githubCalls));
    assert.ok(Date.now() - new Date(status.startedAt).getTime() < 60_000, 'start time of the app');
  } finally {
    await world.close();
  }
});
