import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const sdkVersion = JSON.parse(
  readFileSync(join(root, 'apps/sdk/package.json'), 'utf8'),
).version;
const workflow = yaml.load(
  readFileSync(join(root, '.github/workflows/publish-sdk.yml'), 'utf8'),
);
const resolveStep = workflow.jobs.publish.steps.find(
  (step) => step.name === 'Resolve and gate the version',
);
const HEAD_COMMIT = '1'.repeat(40);
const OTHER_COMMIT = '2'.repeat(40);

function fixture(
  t,
  { tagExists = false, tagCommit = HEAD_COMMIT, headCommit = HEAD_COMMIT } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'postmill-sdk-tag-contract-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  mkdirSync(bin);

  writeFileSync(
    join(bin, 'git'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$MOCK_LOG"
if [ "$1" = "ls-remote" ]; then
  [ "$MOCK_TAG_EXISTS" = "1" ] && exit 0
  exit 2
fi
if [ "$1" = "fetch" ]; then
  [ "$MOCK_TAG_EXISTS" = "1" ] && exit 0
  exit 2
fi
if [ "$1" = "rev-parse" ]; then
  case "$2" in
    HEAD) printf '%s\\n' "$MOCK_HEAD_COMMIT"; exit 0 ;;
    refs/tags/*^{commit}) printf '%s\\n' "$MOCK_TAG_COMMIT"; exit 0 ;;
  esac
  echo "unexpected rev-parse target: $2" >&2
  exit 1
fi
echo "unexpected git invocation: $*" >&2
exit 1
`,
  );
  writeFileSync(
    join(bin, 'npm'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$MOCK_LOG"
if [ "$1" = "view" ]; then
  exit 0
fi
echo "unexpected npm invocation: $*" >&2
exit 1
`,
  );
  chmodSync(join(bin, 'git'), 0o755);
  chmodSync(join(bin, 'npm'), 0o755);

  const log = join(directory, 'commands.log');
  const githubEnv = join(directory, 'github.env');
  const npmrc = join(directory, 'gh-packages.npmrc');
  writeFileSync(log, '');
  writeFileSync(githubEnv, '');

  const env = {
    ...process.env,
    PKG: '@postmill-ai/postmill-sdk',
    GITHUB_ENV: githubEnv,
    RUN_ATTEMPT: '1',
    NPM_CONFIG_USERCONFIG: npmrc,
    MOCK_LOG: log,
    MOCK_TAG_EXISTS: tagExists ? '1' : '0',
    MOCK_TAG_COMMIT: tagCommit,
    MOCK_HEAD_COMMIT: headCommit,
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
  };
  return { env, githubEnv, log };
}

function run(state, overrides) {
  const env = { ...state.env, ...overrides };
  const source = resolveStep.run
    .replaceAll('${{ github.run_attempt }}', '$RUN_ATTEMPT')
    .replaceAll('${{ github.token }}', 'test-token');
  const result = spawnSync('bash', ['-e', '-c', source], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  return { ...result, env };
}

function commands(state) {
  return readFileSync(state.log, 'utf8').split('\n').filter(Boolean);
}

test('a dry-run rehearsal does not require the release tag', (t) => {
  const state = fixture(t);
  const result = run(state, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF_TYPE: 'branch',
    GITHUB_REF_NAME: 'main',
    DRY_RUN: '--dry-run',
  });

  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.deepEqual(commands(state), [
    'view @postmill-ai/postmill-sdk@' + sdkVersion + ' version',
    'view @postmill-ai/postmill-sdk@' + sdkVersion + ' version --registry https://npm.pkg.github.com',
  ]);
  assert.match(
    readFileSync(state.githubEnv, 'utf8'),
    new RegExp(`VER=${sdkVersion}`),
  );
});

test('a manual non-dry-run fails before publishing when the release tag is missing', (t) => {
  const state = fixture(t);
  const result = run(state, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF_TYPE: 'branch',
    GITHUB_REF_NAME: 'main',
    DRY_RUN: '',
  });

  assert.equal(result.status, 1);
  assert.match(
    `${result.stdout}${result.stderr}`,
    new RegExp(
      `Required release tag 'sdk-v${sdkVersion}' does not exist on origin`,
    ),
  );
  assert.ok(
    commands(state).every((line) => line.startsWith('ls-remote')),
    'the workflow must not query or publish to a registry before the tag contract holds',
  );
  assert.equal(readFileSync(state.githubEnv, 'utf8'), '');
});

test('a manual non-dry-run fails before publishing when HEAD is not the release tag commit', (t) => {
  const state = fixture(t, { tagExists: true, tagCommit: OTHER_COMMIT });
  const result = run(state, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF_TYPE: 'branch',
    GITHUB_REF_NAME: 'main',
    DRY_RUN: '',
  });

  assert.equal(result.status, 1);
  assert.match(
    `${result.stdout}${result.stderr}`,
    new RegExp(
      `Release tag 'sdk-v${sdkVersion}' points at ${OTHER_COMMIT}, but this run is publishing ${HEAD_COMMIT}`,
    ),
  );
  assert.ok(
    commands(state).every((line) => !line.startsWith('view ')),
    'the workflow must not query or publish to a registry before HEAD matches the tag',
  );
  assert.equal(readFileSync(state.githubEnv, 'utf8'), '');
});

test('a manual non-dry-run is allowed when HEAD is the release tag commit', (t) => {
  const state = fixture(t, { tagExists: true });
  const result = run(state, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF_TYPE: 'branch',
    GITHUB_REF_NAME: 'main',
    DRY_RUN: '',
  });

  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.ok(
    commands(state).some((line) =>
      line.includes(`refs/tags/sdk-v${sdkVersion}`),
    ),
    'expected the workflow to verify the sdk-v release tag on origin',
  );
  assert.ok(
    commands(state).some((line) => line.startsWith('view ')),
    'expected the matching tag to let the workflow continue to the registry check',
  );
});

test('a manual run from a tag that does not match package.json fails', (t) => {
  const state = fixture(t, { tagExists: true });
  const result = run(state, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: 'sdk-v9.9.9',
    DRY_RUN: '',
  });

  assert.equal(result.status, 1);
  assert.match(
    `${result.stdout}${result.stderr}`,
    /does not match apps\/sdk\/package\.json/,
  );
  assert.equal(readFileSync(state.githubEnv, 'utf8'), '');
});

test('a tag push with the matching release tag passes', (t) => {
  const state = fixture(t, { tagExists: true });
  const result = run(state, {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: `sdk-v${sdkVersion}`,
    DRY_RUN: '',
  });

  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(
    readFileSync(state.githubEnv, 'utf8'),
    new RegExp(`VER=${sdkVersion}`),
  );
});

test('a tag push with a mismatched release tag fails', (t) => {
  const state = fixture(t, { tagExists: true });
  const result = run(state, {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: 'sdk-v9.9.9',
    DRY_RUN: '',
  });

  assert.equal(result.status, 1);
  assert.match(
    `${result.stdout}${result.stderr}`,
    /does not match apps\/sdk\/package\.json/,
  );
});
