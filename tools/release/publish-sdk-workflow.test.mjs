import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const sdkVersion = JSON.parse(readFileSync(join(root, 'apps/sdk/package.json'), 'utf8')).version;
const workflow = YAML.parse(
  readFileSync(join(root, '.github/workflows/publish-sdk.yml'), 'utf8'),
);
const steps = workflow.jobs.publish.steps;
const resolveStep = steps.find((step) => step.name === 'Resolve and gate the version');
const githubPackagesStep = steps.find((step) => step.name === 'Publish to GitHub Packages');
const npmVersionStep = steps.find((step) => step.name === 'Verify bundled npm supports trusted publishing');
const npmPublishStep = steps.find((step) => step.name === 'Publish to npm (OIDC, with provenance)');
const releaseStep = steps.find((step) => step.name === 'Create GitHub Release');

function fixture(t, { npmVersion = '', githubPackagesVersion = '', runAttempt = '1', npmCliVersion = '11.17.0' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'postmill-sdk-workflow-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const npm = join(bin, 'npm');
  const git = join(bin, 'git');
  const log = join(directory, 'npm.log');
  const githubEnv = join(directory, 'github.env');
  const npmrc = join(directory, 'gh-packages.npmrc');
  writeFileSync(npm, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$MOCK_NPM_LOG"
if [ "$1" = --version ]; then
  printf '%s\\n' "$MOCK_NPM_CLI_VERSION"
fi
if [ "$1" = view ]; then
  case "$*" in
    *npm.pkg.github.com*) [ -z "$MOCK_GITHUB_PACKAGES_VERSION" ] || printf '%s\\n' "$MOCK_GITHUB_PACKAGES_VERSION" ;;
    *) [ -z "$MOCK_NPM_VERSION" ] || printf '%s\\n' "$MOCK_NPM_VERSION" ;;
  esac
fi
`);
  writeFileSync(git, `#!/usr/bin/env bash
if [ "$1" = ls-remote ] || [ "$1" = fetch ]; then
  exit 0
fi
if [ "$1" = rev-parse ]; then
  printf '%s\\n' "1111111111111111111111111111111111111111"
  exit 0
fi
exit 1
`);
  chmodSync(npm, 0o755);
  chmodSync(git, 0o755);
  writeFileSync(log, '');
  writeFileSync(githubEnv, '');

  const env = {
    ...process.env,
    PKG: '@postmill-ai/postmill-sdk',
    DRY_RUN: '',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_NAME: `sdk-v${sdkVersion}`,
    GITHUB_ENV: githubEnv,
    RUN_ATTEMPT: runAttempt,
    NPM_CONFIG_USERCONFIG: npmrc,
    MOCK_NPM_LOG: log,
    MOCK_NPM_VERSION: npmVersion,
    MOCK_NPM_CLI_VERSION: npmCliVersion,
    MOCK_GITHUB_PACKAGES_VERSION: githubPackagesVersion,
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
  };
  return { directory, env, log, githubEnv };
}

function script(source) {
  return source
    .replaceAll('${{ github.run_attempt }}', '$RUN_ATTEMPT')
    .replaceAll('${{ github.token }}', 'test-token');
}

function run(source, env) {
  return spawnSync('bash', ['-e', '-c', script(source)], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
}

function runGithubPackagesStep({ env, log, githubEnv }) {
  if (
    githubPackagesStep.if === "env.SKIP_GITHUB_PACKAGES != '1'" &&
    readFileSync(githubEnv, 'utf8').includes('SKIP_GITHUB_PACKAGES=1')
  ) {
    return null;
  }
  return run(githubPackagesStep.run, env);
}

function publishes(log) {
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('publish '));
}

test('uses the Node-bundled npm and retains provenance', () => {
  assert.ok(npmVersionStep);
  assert.doesNotMatch(
    steps.map((step) => step.run || '').join('\n'),
    /npm install -g/,
  );
  assert.match(npmVersionStep.run, /npm is pinned through node-version above/);
  assert.match(npmVersionStep.run, /trusted publishing requires npm >= 11\.5\.1/);
  assert.match(
    npmPublishStep.run,
    /npm publish --access public --provenance \$\{DRY_RUN\}/,
  );
});

test('enforces the npm trusted-publishing floor', (t) => {
  const atFloor = fixture(t, { npmCliVersion: '11.5.1' });
  const accepted = run(npmVersionStep.run, atFloor.env);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Using npm 11\.5\.1 bundled with Node/);

  const belowFloor = fixture(t, { npmCliVersion: '11.5.0' });
  const rejected = run(npmVersionStep.run, belowFloor.env);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /trusted publishing requires npm >= 11\.5\.1/);
});

test('rejects malformed npm version output', (t) => {
  for (const npmCliVersion of ['11.5.0-rc.1', 'warning: npm unavailable']) {
    const state = fixture(t, { npmCliVersion });
    const result = run(npmVersionStep.run, state.env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not an exact numeric major\.minor\.patch release/);
  }
});

test('keeps the release-notes install command unchanged', () => {
  assert.match(
    releaseStep.run,
    /npm install @postmill-ai\/postmill-sdk@\$\{VER\}/,
  );
  assert.doesNotMatch(releaseStep.run, /npm install --ignore-scripts/);
});

test('skips an existing GitHub Packages version on a partial-release re-run', (t) => {
  const state = fixture(t, {
    npmVersion: '1.2.3',
    githubPackagesVersion: '1.2.3',
    runAttempt: '2',
  });
  const resolved = run(resolveStep.run, state.env);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.match(readFileSync(state.githubEnv, 'utf8'), /SKIP_NPM=1/);
  assert.match(readFileSync(state.githubEnv, 'utf8'), /SKIP_GITHUB_PACKAGES=1/);

  const published = runGithubPackagesStep(state);
  assert.equal(published, null);
  assert.deepEqual(publishes(state.log), []);
});

test('still publishes a missing GitHub Packages version on a re-run', (t) => {
  const state = fixture(t, { npmVersion: '1.2.3', runAttempt: '2' });
  const resolved = run(resolveStep.run, state.env);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.doesNotMatch(readFileSync(state.githubEnv, 'utf8'), /SKIP_GITHUB_PACKAGES=1/);

  const published = runGithubPackagesStep(state);
  assert.equal(published.status, 0, published.stderr);
  assert.deepEqual(publishes(state.log), [
    'publish --registry https://npm.pkg.github.com',
  ]);
});

test('preserves publishing on a fresh run when neither registry has the version', (t) => {
  const state = fixture(t);
  const resolved = run(resolveStep.run, state.env);
  assert.equal(resolved.status, 0, resolved.stderr);

  const published = runGithubPackagesStep(state);
  assert.equal(published.status, 0, published.stderr);
  assert.deepEqual(publishes(state.log), [
    'publish --registry https://npm.pkg.github.com',
  ]);
});

test('fails before npm publication when a fresh run already has the GitHub Packages version', (t) => {
  const state = fixture(t, { githubPackagesVersion: '1.2.3' });
  const resolved = run(resolveStep.run, state.env);

  assert.equal(resolved.status, 1);
  assert.match(`${resolved.stdout}${resolved.stderr}`, /already on GitHub Packages/);
  assert.deepEqual(publishes(state.log), []);
});
