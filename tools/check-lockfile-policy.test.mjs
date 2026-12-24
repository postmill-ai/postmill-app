import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  changedPackageVersions,
  checkPackagePolicy,
  evaluateLockfilePolicy,
  fetchNpmPackument,
  parsePackageKey,
  readPolicy,
} from './check-lockfile-policy.mjs';
import { parseLockfilePackages, parseWorkspacePolicy } from './lockfile-yaml.mjs';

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

function withIntegrity(value, manifest = {}) {
  return { ...manifest, dist: { ...manifest.dist, integrity: value } };
}

const packuments = {
  young: packument('2.0.0', withIntegrity('sha512-young-new'), YOUNG, { '1.0.0': {} }),
  'young-exempt': packument('2.0.0', withIntegrity('sha512-young-exempt-new'), YOUNG, { '1.0.0': {} }),
  'provenance-loss': packument('2.0.0', withIntegrity('sha512-provenance-new'), CURRENT, { '1.0.0': provenance }),
  'trusted-loss': packument('2.0.0', withIntegrity('sha512-trusted-new', provenance), CURRENT, { '1.0.0': trusted }),
  'trust-exempt': packument('2.0.0', withIntegrity('sha512-trust-exempt-new'), CURRENT, { '1.0.0': provenance }),
  'prerelease-trust': packument('2.0.0', withIntegrity('sha512-prerelease-new'), CURRENT, { '1.0.0': {}, '2.0.0-rc.0': trusted }),
  'old-package': packument('2.0.0', withIntegrity('sha512-old-package-new'), CURRENT, { '1.0.0': {} }),
  'integrity-change': packument('1.0.0', withIntegrity('sha512-before')),
  '@scope/new': packument('1.0.0', withIntegrity('sha512-scoped')),
  'remote-tarball': packument('1.0.0', withIntegrity('sha512-remote')),
  'repo-package': packument('1.0.0', withIntegrity('sha512-repo')),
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
    ...overrides,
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
  assert.deepEqual(parsePackageKey('git-package@git+ssh://git@github.com/example/repo.git'), {
    name: 'git-package',
    version: 'git+ssh://git@github.com/example/repo.git',
    id: 'git-package@git+ssh://git@github.com/example/repo.git',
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
    'remote-tarball@1.0.0',
    'repo-package@1.0.0',
    'new-git@https://github.com/example/repo.git',
    'git-package@git+ssh://git@github.com/example/repo.git',
    'file-tarball@file:vendor/foo.tgz',
  ]));
  assert.ok(!changed.includes('unchanged@1.0.0'));
  assert.ok(!changed.includes('peer-only@1.0.0'));
  assert.ok(!changed.includes('metadata-only@1.0.0'));
  assert.ok(!changed.includes('resolution-details@1.0.0'));
  assert.ok(!changed.some((id) => id.startsWith('workspace-')));
});

test('fixture lockfile rejects policy violations and unsafe resolutions', async () => {
  const { changed, failures } = await evaluate({
    workspacePath: 'e2e/pnpm-workspace.yaml',
  });
  assert.equal(changed.length, 14);
  assert.equal(failures.length, 9, failures.join('\n'));
  assert.ok(failures.some((failure) => failure.startsWith('young@2.0.0 was published 1380.0 minutes ago')));
  assert.ok(failures.some((failure) => failure.startsWith('provenance-loss@2.0.0 has no trust evidence')));
  assert.ok(failures.some((failure) => failure.includes('minimumReleaseAgeExclude entry in e2e/pnpm-workspace.yaml')));
  assert.ok(failures.some((failure) => failure.includes('trustPolicyExclude entry in e2e/pnpm-workspace.yaml')));
  assert.ok(failures.some((failure) => failure.startsWith('trusted-loss@2.0.0 has provenance attestation')));
  assert.ok(failures.some((failure) => failure.startsWith('integrity-change@1.0.0 lockfile integrity does not match')));
  assert.ok(failures.some((failure) => failure.startsWith('remote-tarball@1.0.0 has a non-registry resolution')));
  assert.ok(failures.some((failure) => failure.startsWith('repo-package@1.0.0 has a non-registry resolution')));
  assert.ok(failures.some((failure) => failure.startsWith('new-git@https://github.com/example/repo.git has a non-semver')));
  assert.ok(failures.some((failure) => failure.startsWith('git-package@git+ssh://git@github.com/example/repo.git has a non-semver')));
  assert.ok(failures.some((failure) => failure.startsWith('file-tarball@file:vendor/foo.tgz has a non-semver')));
  assert.ok(!failures.some((failure) => failure.startsWith('prerelease-trust@2.0.0')));
});

test('release-age exclusion does not bypass the trust check', async () => {
  const { failures } = await evaluate({
    packuments: {
      'young-exempt': packument('2.0.0', withIntegrity('sha512-young-exempt-new'), YOUNG, { '1.0.0': provenance }),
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
  assert.throws(() => readPolicy(workspaceText.replace('young-exempt@2.0.0', 'young-exempt@^2.0.0')), /minimumReleaseAgeExclude.*exact name@version/);
  assert.throws(() => readPolicy(workspaceText.replace('young-exempt@2.0.0', "'@scope/'")), /minimumReleaseAgeExclude.*exact name@version/);
  assert.throws(() => readPolicy('', 'e2e/pnpm-workspace.yaml'), /e2e\/pnpm-workspace\.yaml is empty/);
  assert.throws(
    () => readPolicy(workspaceText.replace('minimumReleaseAge: 1440', 'minimumReleaseAge: 1439'), 'e2e/pnpm-workspace.yaml'),
    /e2e\/pnpm-workspace\.yaml: minimumReleaseAge must be at least 1440/,
  );
  assert.throws(
    () => readPolicy(workspaceText.replace('young-exempt@2.0.0', 'young-exempt@^2.0.0'), 'e2e/pnpm-workspace.yaml'),
    /e2e\/pnpm-workspace\.yaml: minimumReleaseAgeExclude entry/,
  );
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


test('earlier versions without publication times do not block trust comparison', () => {
  const policy = readPolicy('minimumReleaseAge: 1440\ntrustPolicy: no-downgrade\n');
  const metadata = packument('2.0.0', withIntegrity('sha512-new'), CURRENT, { '1.0.0': trusted });
  delete metadata.time['1.0.0'];
  assert.deepEqual(checkPackagePolicy(
    { name: 'example', version: '2.0.0', id: 'example@2.0.0', resolution: { integrity: 'sha512-new' } },
    metadata,
    policy,
    NOW,
  ), []);
});

test('accepts pnpm SHA-1 SRI when npm only provides dist.shasum', () => {
  const policy = readPolicy('minimumReleaseAge: 1440\ntrustPolicy: no-downgrade\n');
  const shasum = '0123456789abcdef0123456789abcdef01234567';
  const integrity = `sha1-${Buffer.from(shasum, 'hex').toString('base64')}`;
  assert.deepEqual(checkPackagePolicy(
    { name: 'legacy', version: '1.0.0', id: 'legacy@1.0.0', resolution: { integrity } },
    packument('1.0.0', { dist: { shasum } }),
    policy,
    NOW,
  ), []);
});

test('registry requests retry rate limits, server errors, and network failures', async () => {
  let request = 0;
  const result = await fetchNpmPackument('retry', async () => {
    request++;
    if (request === 1) return { ok: false, status: 429 };
    if (request === 2) return { ok: false, status: 503 };
    if (request === 3) throw new Error('connection reset');
    return { ok: true, json: async () => ({ versions: {} }) };
  }, { backoffMs: 0 });
  assert.equal(request, 4);
  assert.deepEqual(result, { versions: {} });
});


test('vendored parser reads block resolutions and inline policy exclusions', () => {
  const packages = parseLockfilePackages(`packages:\n  '@scope/pkg@1.0.0':\n    resolution:\n      integrity: sha512-test\n      tarball: https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz\n`);
  assert.deepEqual(packages['@scope/pkg@1.0.0'].resolution, {
    integrity: 'sha512-test',
    tarball: 'https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz',
  });
  assert.deepEqual(parseWorkspacePolicy(`minimumReleaseAge: 1440\nminimumReleaseAgeExclude: [foo@1.0.0, '@scope/bar@2.0.0']\ntrustPolicy: no-downgrade\ntrustPolicyExclude: []\n`), {
    minimumReleaseAge: 1440,
    minimumReleaseAgeExclude: ['foo@1.0.0', '@scope/bar@2.0.0'],
    trustPolicy: 'no-downgrade',
    trustPolicyExclude: [],
  });
});

test('non-canonical package entries fail closed instead of being skipped', () => {
  const forms = [
    '? evil-pkg@1.0.0\n  : resolution: {integrity: sha512-evil, tarball: https://evil.example/e.tgz}',
    'evil-pkg@1.0.0: # x\n    resolution: {integrity: sha512-evil, tarball: https://evil.example/e.tgz}',
    "evil@6.6.6: {resolution: {integrity: sha512-evil, tarball: 'https://evil.example/e.tgz'}}",
  ];
  for (const form of forms) {
    assert.throws(() => parseLockfilePackages(`packages:\n${form}`), /Unsupported/);
  }
});

test('lockfile reader errors name the selected lockfile', () => {
  assert.throws(
    () => changedPackageVersions(
      'packages:\n? evil-pkg@1.0.0\n  : resolution: {integrity: sha512-evil}\n',
      'packages:\n? evil-pkg@1.0.0\n  : resolution: {integrity: sha512-evil}\n',
      'e2e/pnpm-lock.yaml',
    ),
    /e2e\/pnpm-lock\.yaml: Unsupported/,
  );
  assert.throws(
    () => changedPackageVersions('', '', 'e2e/pnpm-lock.yaml'),
    /e2e\/pnpm-lock\.yaml has no packages object/,
  );
});

test('git resolution commit, path, and type changes are detected', () => {
  const base = `packages:\n  git-package@git+ssh://git@github.com/example/repo.git:\n    resolution: {commit: abc, repo: git+ssh://git@github.com/example/repo.git, type: git}\n`;
  const current = base.replace('commit: abc', 'commit: evil');
  assert.deepEqual(
    changedPackageVersions(base, current).map(({ id }) => id),
    ['git-package@git+ssh://git@github.com/example/repo.git'],
  );
});

test('workspace comments and zero-indent exclusion items are honored', () => {
  const policy = readPolicy(`minimumReleaseAge: 1440 # 24h\ntrustPolicy: no-downgrade\ntrustPolicyExclude:\n- chokidar@4.0.3\n`);
  assert.equal(policy.minimumReleaseAge, 1440);
  assert.ok(policy.trustPolicyExclude.has('chokidar@4.0.3'));
});

test('pnpm name and version fields reach non-registry refusals', async () => {
  const base = `packages:\n  unchanged@1.0.0:\n    resolution: {integrity: sha512-unchanged}\n`;
  const current = `${base}  bar@git+https://github.com/acme/bar.git#abc123:\n    resolution: {commit: abc123, repo: git+https://github.com/acme/bar.git, type: git}\n    name: bar\n    version: 1.0.0\n  tarball@https://example.com/bar.tgz:\n    resolution: {integrity: sha512-bar, tarball: https://example.com/bar.tgz}\n    name: bar\n    version: 1.0.0\n`;
  const result = await evaluateLockfilePolicy({
    baseLockfileText: base,
    currentLockfileText: current,
    workspaceText: 'minimumReleaseAge: 1440\ntrustPolicy: no-downgrade\n',
    fetchPackument: async () => assert.fail('non-registry entries must not request registry metadata'),
  });
  assert.equal(result.changed.length, 2);
  assert.equal(result.failures.length, 2);
  assert.ok(result.failures.every((failure) => failure.includes('non-semver, non-registry resolution')));
});

test('flow resolution keys are unquoted and validated', () => {
  const packages = parseLockfilePackages(`packages:\n  evil@6.6.6:\n    resolution: {integrity: sha512-real, "tarball": https://evil.example/x.tgz}\n`);
  assert.equal(packages['evil@6.6.6'].resolution.tarball, 'https://evil.example/x.tgz');
  assert.throws(
    () => parseLockfilePackages(`packages:\n  evil@6.6.6:\n    resolution: {integrity: sha512-real, ? tarball: https://evil.example/x.tgz}\n`),
    /Unsupported resolution property/,
  );
});

test('misindented package resolutions fail closed', () => {
  const forms = [
    `  evil@6.6.6:\n      resolution:\n        integrity: sha512-evil`,
    `  evil@6.6.6:\n    resolution:\n        integrity: sha512-evil`,
  ];
  for (const form of forms) {
    assert.throws(() => parseLockfilePackages(`packages:\n${form}\n`), /Unsupported nesting/);
  }
});

test('manual and tag runs compare against the default branch', async () => {
  const action = await readFile(new URL('../.github/actions/check-lockfile-policy/action.yml', import.meta.url), 'utf8');
  assert.match(action, /DEFAULT_BRANCH: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(action, /elif \[ -n "\$DEFAULT_BRANCH" \]; then\n\s+BASE_REF="origin\/\$DEFAULT_BRANCH"/);
  assert.match(action, /git cat-file -e "\$EVENT_BEFORE\^\{commit\}"/);
  assert.match(action, /GITHUB_REF" = "refs\/heads\/\$DEFAULT_BRANCH"/);
});

test('action checks the root, e2e, and docs lockfiles', async () => {
  const action = await readFile(new URL('../.github/actions/check-lockfile-policy/action.yml', import.meta.url), 'utf8');
  assert.match(action, /node tools\/check-lockfile-policy\.mjs --base "\$BASE_REF"\n/);
  assert.match(action, /--lockfile e2e\/pnpm-lock\.yaml --workspace e2e\/pnpm-workspace\.yaml/);
  assert.match(action, /--lockfile docs\/pnpm-lock\.yaml --workspace docs\/pnpm-workspace\.yaml/);
});

test('docs workflow checks policy before installing and builds the site', async () => {
  const workflow = await readFile(new URL('../.github/workflows/docs.yml', import.meta.url), 'utf8');
  const policy = workflow.indexOf('uses: ./.github/actions/check-lockfile-policy');
  const install = workflow.indexOf('run: pnpm install --frozen-lockfile');
  const build = workflow.indexOf('run: pnpm build');
  assert.match(workflow, /pull_request:\n    paths:\n      - 'docs\/\*\*'/);
  assert.ok(
    workflow.includes(
      'concurrency:\n  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}',
    ),
  );
  assert.ok(
    workflow.includes(
      "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
    ),
  );
  assert.doesNotMatch(workflow, /^  merge_group:/m);
  assert.ok(policy >= 0 && install > policy && build > install);
});

test('CLI rejects a changed non-registry entry in a non-root lockfile', async () => {
  const repository = await mkdtemp(join(tmpdir(), 'lockfile-policy-e2e-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repository, stdio: 'ignore' });
    await mkdir(join(repository, 'e2e'));
    const lockfile = 'packages:\n  existing@1.0.0:\n    resolution: {integrity: sha512-existing}\n';
    await writeFile(join(repository, 'e2e/pnpm-lock.yaml'), lockfile);
    await writeFile(
      join(repository, 'e2e/pnpm-workspace.yaml'),
      'minimumReleaseAge: 1440\ntrustPolicy: no-downgrade\n',
    );
    git('init', '-b', 'main');
    git('config', 'user.name', 'Lockfile Policy Test');
    git('config', 'user.email', 'lockfile-policy@example.invalid');
    git('add', 'e2e/pnpm-lock.yaml', 'e2e/pnpm-workspace.yaml');
    git('commit', '-m', 'base');
    await writeFile(
      join(repository, 'e2e/pnpm-lock.yaml'),
      `${lockfile}  evil@git+https://evil.example/e.git#abc:\n    resolution: {commit: abc, repo: git+https://evil.example/e.git, type: git}\n`,
    );

    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./check-lockfile-policy.mjs', import.meta.url)),
        '--base',
        'main',
        '--lockfile',
        'e2e/pnpm-lock.yaml',
        '--workspace',
        'e2e/pnpm-workspace.yaml',
      ],
      { cwd: repository, encoding: 'utf8' },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /evil@git\+https:\/\/evil\.example\/e\.git#abc.*non-semver, non-registry resolution/);
    assert.match(result.stderr, /release policy in e2e\/pnpm-lock\.yaml/);
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
});
