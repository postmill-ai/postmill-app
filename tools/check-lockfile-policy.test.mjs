import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  changedPackageVersions,
  checkPackagePolicy,
  evaluateLockfilePolicy,
  fetchNpmPackument,
  parsePackageKey,
  readPolicy,
} from './check-lockfile-policy.mjs';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const OLD = '2026-12-20T12:00:00.000Z';
const CURRENT = '2026-12-21T12:00:00.000Z';
const YOUNG = '2026-12-22T13:00:00.000Z';
const provenance = { dist: { attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } } };
const trusted = { _npmUser: { trustedPublisher: { id: 'github' } }, ...provenance };

function packument(currentVersion, currentManifest = {}, currentTime = CURRENT, earlier = {}) {
  const versions = { ...earlier, [currentVersion]: currentManifest };
  return {
    time: {
      created: OLD,
      modified: currentTime,
      ...Object.fromEntries(Object.keys(earlier).map((version) => [version, OLD])),
      [currentVersion]: currentTime,
    },
    versions,
  };
}

const packuments = {
  young: packument('2.0.0', {}, YOUNG, { '1.0.0': {} }),
  'young-exempt': packument('2.0.0', {}, YOUNG, { '1.0.0': {} }),
  'provenance-loss': packument('2.0.0', {}, CURRENT, { '1.0.0': provenance }),
  'trusted-loss': packument('2.0.0', provenance, CURRENT, { '1.0.0': trusted }),
  'trust-exempt': packument('2.0.0', {}, CURRENT, { '1.0.0': provenance }),
  'prerelease-trust': packument('2.0.0', {}, CURRENT, { '1.0.0': {}, '2.0.0-rc.0': trusted }),
  'old-package': packument('2.0.0', {}, CURRENT, { '1.0.0': {} }),
  'integrity-change': packument('1.0.0'),
  '@scope/new': packument('1.0.0'),
};

async function fixtures() {
  const [baseLockfileText, currentLockfileText, workspaceText] = await Promise.all([
    readFile(new URL('./fixtures/lockfile-policy/base.yaml', import.meta.url), 'utf8'),
    readFile(new URL('./fixtures/lockfile-policy/current.yaml', import.meta.url), 'utf8'),
    readFile(new URL('./fixtures/lockfile-policy/workspace.yaml', import.meta.url), 'utf8'),
  ]);
  return { baseLockfileText, currentLockfileText, workspaceText };
}

async function evaluate(overrides = {}) {
  return evaluateLockfilePolicy({
    ...await fixtures(),
    now: NOW,
    fetchPackument: async (name) => {
      assert.ok(packuments[name], `Unexpected registry request for ${name}`);
      return structuredClone(overrides.packuments?.[name] ?? packuments[name]);
    },
  });
}

test('package keys handle scopes, peer suffixes, and npm aliases', () => {
  assert.deepEqual(parsePackageKey('@scope/pkg@1.2.3(react@19.2.7)'), {
    name: '@scope/pkg', version: '1.2.3', id: '@scope/pkg@1.2.3',
  });
  assert.deepEqual(parsePackageKey('alias@npm:real-package@2.0.0'), {
    name: 'real-package', version: '2.0.0', id: 'real-package@2.0.0',
  });
});

test('only new versions and changed resolutions are selected', async () => {
  const { baseLockfileText, currentLockfileText } = await fixtures();
  const changed = changedPackageVersions(baseLockfileText, currentLockfileText).map(({ id }) => id);
  assert.deepEqual(new Set(changed), new Set([
    'young@2.0.0',
    'young-exempt@2.0.0',
    'provenance-loss@2.0.0',
    'trusted-loss@2.0.0',
    'trust-exempt@2.0.0',
    'prerelease-trust@2.0.0',
    'old-package@2.0.0',
    'integrity-change@1.0.0',
    '@scope/new@1.0.0',
  ]));
  assert.ok(!changed.includes('unchanged@1.0.0'));
  assert.ok(!changed.includes('peer-only@1.0.0'));
});

test('fixture lockfile rejects young releases and both trust downgrades', async () => {
  const { changed, failures } = await evaluate();
  assert.equal(changed.length, 9);
  assert.equal(failures.length, 3, failures.join('\n'));
  assert.ok(failures.some((failure) => failure.startsWith('young@2.0.0 was published 1380.0 minutes ago')));
  assert.ok(failures.some((failure) => failure.startsWith('provenance-loss@2.0.0 has no trust evidence')));
  assert.ok(failures.some((failure) => failure.startsWith('trusted-loss@2.0.0 has provenance attestation')));
  assert.ok(!failures.some((failure) => failure.startsWith('prerelease-trust@2.0.0')));
});

test('release-age exclusion does not bypass the trust check', async () => {
  const { failures } = await evaluate({
    packuments: {
      'young-exempt': packument('2.0.0', {}, YOUNG, { '1.0.0': provenance }),
    },
  });
  const exemptFailures = failures.filter((failure) => failure.startsWith('young-exempt@2.0.0'));
  assert.equal(exemptFailures.length, 1);
  assert.match(exemptFailures[0], /has no trust evidence/);
  assert.doesNotMatch(exemptFailures[0], /was published/);
});

test('policy requires the minimum age, no-downgrade, and exact exclusions', async () => {
  const { workspaceText } = await fixtures();
  assert.throws(() => readPolicy(workspaceText.replace('minimumReleaseAge: 1440', 'minimumReleaseAge: 1439')), /at least 1440/);
  assert.throws(() => readPolicy(workspaceText.replace('trustPolicy: no-downgrade', 'trustPolicy: off')), /must be no-downgrade/);
  assert.throws(() => readPolicy(workspaceText.replace('young-exempt@2.0.0', 'young-exempt@^2.0.0')), /exact name@version/);
});

test('missing current registry metadata fails closed', () => {
  const policy = readPolicy('minimumReleaseAge: 1440\ntrustPolicy: no-downgrade\n');
  assert.throws(() => checkPackagePolicy(
    { name: 'missing', version: '1.0.0', id: 'missing@1.0.0' },
    { time: { '1.0.0': OLD }, versions: {} },
    policy,
    NOW,
  ), /no version manifest/);
});

test('scoped registry requests stay on the npm registry', async () => {
  let requestedUrl;
  await fetchNpmPackument('@scope/new', async (url) => {
    requestedUrl = url;
    return { ok: true, json: async () => packuments['@scope/new'] };
  });
  assert.equal(requestedUrl, 'https://registry.npmjs.org/@scope%2Fnew');
});
