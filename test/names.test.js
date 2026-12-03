import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultRepoName, isValidRepoName, nameKeys, namesMatch, normalizeName, slugify } from '../src/names.js';

test('normalizeName removes case, accents and punctuation', () => {
  assert.equal(normalizeName('Météo-France (Vigilance)'), 'meteofrancevigilance');
  assert.equal(normalizeName('  Oral-B  '), 'oralb');
});

test('nameKeys ignores noise words like "gladys"', () => {
  assert.ok(nameKeys('gladys-google-cast').includes('googlecast'));
  assert.ok(nameKeys('GladysAirplay').includes('airplay'));
  assert.ok(namesMatch('Gladys AirPlay', 'AirPlay'));
  assert.ok(!namesMatch('Google Cast', 'Google'));
});

test('slugify and defaultRepoName build a clean repository name', () => {
  assert.equal(slugify('Météo France (Vigilance)!'), 'meteo-france-vigilance');
  assert.equal(defaultRepoName('Oral-B'), 'gladys-oral-b');
  assert.equal(defaultRepoName('Gladys Velux'), 'gladys-velux');
});

test('isValidRepoName follows the GitHub rules', () => {
  assert.ok(isValidRepoName('gladys-oral-b'));
  assert.ok(!isValidRepoName('bad name'));
  assert.ok(!isValidRepoName('..'));
  assert.ok(!isValidRepoName('x.git'));
  assert.ok(!isValidRepoName(''));
});

test('close names: same brand or acronym, rare in the tracker (« DSMR Reader » / « DSMR Smart Meter »)', async () => {
  const { distinctiveWords, similarTo, wordCounts } = await import('../src/names.js');
  assert.deepEqual(distinctiveWords('DSMR Reader'), ['dsmr'], 'reader is a generic word');
  assert.deepEqual(distinctiveWords('Météo Truc'), ['truc'], 'météo is a kind of integration');
  const names = ['DSMR Smart Meter', 'DSMR Reader', 'Google Home', 'Google Cast', 'Google Calendar', 'Google Drive', 'Google Photos', 'Engie France', 'Mysa'];
  const counts = wordCounts(names);
  const close = (name) => similarTo(name, names.filter((n) => n !== name).map((n) => ({ name: n })), counts).map((c) => c.name);
  assert.deepEqual(close('DSMR Reader'), ['DSMR Smart Meter']);
  assert.deepEqual(close('Google Photos'), [], 'google: in too many names to tell anything');
  assert.deepEqual(close('Engie France'), []);
});

test('name check: « Intégrations proches » warns without taking the name', async () => {
  const { checkName } = await import('../src/launch/checks.js');
  const item = (name, bucket, extra = {}) => ({ key: `k:${name}`, name, bucket, status: bucket === 'free' ? 'Libre' : 'Développée', ...extra });
  const board = {
    columns: {
      exists: [item('DSMR Smart Meter', 'exists', { repo: 'gboulvin/gladys-dsmr' }), item('Ancien Truc', 'exists', { status: 'Archivée, dépréciée ou supprimée' })],
      progress: [],
      free: [item('DSMR Reader', 'free'), item('Nouveau Truc', 'free')],
    },
  };
  const deps = {
    board: async () => ({ board }).board,
    storeIndex: async () => [],
    forumSearch: async () => [],
    forumMentions: async () => [],
    forumClaims: async () => [],
    github: { exists: async () => false },
  };
  const report = await checkName({ displayName: 'DSMR Reader', repoName: 'gladys-dsmr-reader', owner: 'alice', ideaKey: 'k:DSMR Reader' }, deps);
  const similar = report.checks.find((c) => c.source === 'similar');
  assert.equal(similar.warn, true);
  assert.match(similar.message, /^Proche de « DSMR Smart Meter » \(tracker : Développée\)/);
  assert.equal(similar.link, 'https://github.com/gboulvin/gladys-dsmr');
  assert.deepEqual([report.conflicts, report.similar, report.free], [0, 1, true], 'a warning, not a conflict');
  // An archived integration does not count.
  const again = await checkName({ displayName: 'Nouveau Truc', repoName: 'gladys-nouveau-truc', owner: 'alice', ideaKey: 'k:Nouveau Truc' }, deps);
  assert.equal(again.similar, 0);
});

test('checkName: an idea « Annoncée sur le forum » by the person who launches is not taken', async () => {
  const { checkName } = await import('../src/launch/checks.js');
  const announced = (name, username) => ({
    key: `k:${name}`,
    name,
    bucket: 'progress',
    status: 'Annoncée sur le forum',
    claim: { username, postNumber: 618 },
  });
  const board = { columns: { exists: [], progress: [announced('Indra', 'GBoulvin'), announced('Lucid', 'someone')], free: [] } };
  const deps = {
    board: async () => board,
    storeIndex: async () => [],
    forumSearch: async () => [],
    forumMentions: async () => [],
    forumClaims: async () => [],
    github: { exists: async () => false },
  };
  const target = (name) => ({ displayName: name, repoName: `gladys-${name.toLowerCase()}`, owner: 'gboulvin', ideaKey: `k:${name}` });

  // A planned batch: the tracker saw the « Je prends » before the launch.
  const own = await checkName({ ...target('Indra'), forumUser: 'gboulvin' }, deps);
  const tracker = own.checks.find((c) => c.source === 'tracker');
  assert.equal(tracker.ok, true);
  assert.match(tracker.message, /Annoncée par vous sur le forum \(n° 618\)/);
  assert.equal(own.conflicts, 0);

  // Someone else's announcement, or no forum account: still taken.
  assert.equal((await checkName({ ...target('Lucid'), forumUser: 'gboulvin' }, deps)).conflicts, 1);
  assert.equal((await checkName(target('Indra'), deps)).conflicts, 1);
});
