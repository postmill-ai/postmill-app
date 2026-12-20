/**
 * Unit tests for verify-deploy.mjs.
 *
 * Run with: node --test tools/release/verify-deploy.test.mjs
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildImportChunkCases,
  evaluateImportResults,
  evaluateSentryEnv,
  formatHuman,
  parseArgs,
  parseEnvBlock,
  parseProcStartTicks,
  parseProcUptimeSeconds,
  parseSystemctlShow,
  verifyDeploy,
} from './verify-deploy.mjs';

test('parseEnvBlock reads NUL-separated /proc/<pid>/environ blocks', () => {
  const env = parseEnvBlock(Buffer.from('NODE_ENV=production\0SENTRY_RELEASE=abc123\0EMPTY=\0'));

  assert.equal(env.NODE_ENV, 'production');
  assert.equal(env.SENTRY_RELEASE, 'abc123');
  assert.equal(env.EMPTY, '');
});

test('parseEnvBlock reads dotenv-style files, quotes and comments', () => {
  const env = parseEnvBlock(
    ['# comment', 'NODE_ENV=production', 'SENTRY_RELEASE="v2.0.0"', "DSN='https://x'", ''].join('\n'),
  );

  assert.equal(env.NODE_ENV, 'production');
  assert.equal(env.SENTRY_RELEASE, 'v2.0.0');
  assert.equal(env.DSN, 'https://x');
  assert.equal(env['# comment'], undefined);
});

test('evaluateSentryEnv skips when Sentry is disabled', () => {
  assert.equal(evaluateSentryEnv({}).status, 'skip');
});

test('evaluateSentryEnv skips when DEV_DISABLE_SENTRY is true or 1, even with a DSN and no release', () => {
  for (const disabled of ['true', '1']) {
    const result = evaluateSentryEnv({
      NEXT_PUBLIC_SENTRY_DSN: 'https://x',
      DEV_DISABLE_SENTRY: disabled,
    });

    assert.equal(result.status, 'skip', disabled);
    assert.match(result.detail, /DEV_DISABLE_SENTRY/);
  }
});

test('evaluateSentryEnv fails when the DSN is set but SENTRY_RELEASE is missing', () => {
  const result = evaluateSentryEnv({ NEXT_PUBLIC_SENTRY_DSN: 'https://x' });

  assert.equal(result.status, 'fail');
  assert.match(result.detail, /SENTRY_RELEASE is not set/);
});

test('evaluateSentryEnv passes when SENTRY_RELEASE is set', () => {
  const result = evaluateSentryEnv({
    NEXT_PUBLIC_SENTRY_DSN: 'https://x',
    SENTRY_RELEASE: '1d8f6e3f1',
  });

  assert.equal(result.status, 'pass');
  assert.equal(result.release, '1d8f6e3f1');
});

test('evaluateSentryEnv enforces --expect-sha, allowing an abbreviated SHA', () => {
  const base = { NEXT_PUBLIC_SENTRY_DSN: 'https://x', SENTRY_RELEASE: '1d8f6e3f1' };

  assert.equal(evaluateSentryEnv(base, { expectSha: '1d8f6e3f1773' }).status, 'pass');
  assert.equal(evaluateSentryEnv(base, { expectSha: 'deadbeef' }).status, 'fail');
});

test('evaluateSentryEnv requires exact tag equality', () => {
  const withRelease = (release) => ({
    NEXT_PUBLIC_SENTRY_DSN: 'https://x',
    SENTRY_RELEASE: release,
  });

  assert.equal(evaluateSentryEnv(withRelease('v2.0.0'), { expectSha: 'v2.0.0' }).status, 'pass');
  assert.equal(evaluateSentryEnv(withRelease('v1'), { expectSha: 'v1.7.0' }).status, 'fail');
  assert.equal(evaluateSentryEnv(withRelease('v2.0.0'), { expectSha: 'v2.0.0-rc1' }).status, 'fail');
  assert.equal(evaluateSentryEnv(withRelease('1d8f6e'), { expectSha: '1d8f6e3f1773' }).status, 'fail');
});

test('evaluateSentryEnv rejects short SHA prefixes and accepts 7+ hex characters', () => {
  const full = '1d8f6e3f1773abcd';
  const withRelease = (release) => ({
    NEXT_PUBLIC_SENTRY_DSN: 'https://x',
    SENTRY_RELEASE: release,
  });

  for (const short of [full.slice(0, 1), full.slice(0, 2), full.slice(0, 3), full.slice(0, 4), full.slice(0, 5), full.slice(0, 6)]) {
    assert.equal(evaluateSentryEnv(withRelease(short), { expectSha: full }).status, 'fail', short);
    assert.equal(evaluateSentryEnv(withRelease(full), { expectSha: short }).status, 'fail', short);
  }

  assert.equal(evaluateSentryEnv(withRelease(full.slice(0, 7)), { expectSha: full }).status, 'pass');
  assert.equal(evaluateSentryEnv(withRelease(full), { expectSha: full.slice(0, 7) }).status, 'pass');
});

test('buildImportChunkCases hits both sides of the 12 MiB character bound', () => {
  const cases = buildImportChunkCases(16);

  assert.equal(cases.length, 8);
  assert.ok(cases.some((entry) => entry.expect === 'accept' && entry.data.length === 16));
  assert.ok(cases.some((entry) => entry.expect === 'reject' && entry.data.length === 20));
  assert.equal(cases.find((entry) => entry.name.includes('invalid char')).data.length, 16);
});

test('evaluateImportResults passes only when every case matches its expectation', () => {
  const pass = evaluateImportResults([
    { name: 'valid', expect: 'accept', outcome: 'accept' },
    { name: 'invalid', expect: 'reject', outcome: 'reject' },
  ]);
  assert.equal(pass.status, 'pass');

  const overflow = evaluateImportResults([
    { name: 'valid', expect: 'accept', outcome: 'stack-overflow', message: 'RangeError' },
  ]);
  assert.equal(overflow.status, 'fail');
  assert.match(overflow.detail, /valid.*stack-overflow/);

  const acceptedTooMuch = evaluateImportResults([
    { name: 'invalid', expect: 'reject', outcome: 'accept' },
  ]);
  assert.equal(acceptedTooMuch.status, 'fail');
});

test('parseSystemctlShow parses key=value properties', () => {
  const properties = parseSystemctlShow(
    'MainPID=4321\nActiveState=active\nSubState=running\n',
  );

  assert.equal(properties.MainPID, '4321');
  assert.equal(properties.ActiveState, 'active');
  assert.equal(properties.SubState, 'running');
});

test('parseProcStartTicks reads field 22 even when comm contains spaces and parentheses', () => {
  const stat = `4321 (node (worker) ) S ${Array(18).fill('0').join(' ')} 9280000 0\n`;

  assert.equal(parseProcStartTicks(stat), 9280000);
  assert.equal(parseProcStartTicks('not a stat line'), undefined);
});

test('parseProcUptimeSeconds reads the first uptime field', () => {
  assert.equal(parseProcUptimeSeconds('100000.25 200000.50\n'), 100000.25);
  assert.equal(parseProcUptimeSeconds(''), undefined);
});

test('parseArgs rejects unknown flags and missing values', () => {
  assert.throws(() => parseArgs(['--nope']), /Unknown argument/);
  assert.throws(() => parseArgs(['--expect-sha']), /requires a value/);
});

test('parseArgs tracks whether --render-image was explicitly supplied', () => {
  assert.equal(parseArgs([]).renderImageExplicit, false);

  const explicit = parseArgs(['--render-image', 'localhost/explicit-render:release']);
  assert.equal(explicit.renderImageExplicit, true);
  assert.equal(explicit.renderImage, 'localhost/explicit-render:release');
});

function fakeDeps(overrides = {}) {
  const calls = [];
  const files = new Map();
  const responses = new Map();
  const stats = new Map();

  return {
    calls,
    files,
    responses,
    stats,
    run(command, args) {
      calls.push([command, ...args].join(' '));
      const key = `${command} ${args.join(' ')}`;
      const handler = responses.get(key);
      if (handler) return handler();
      return { status: 0, stdout: '', stderr: '' };
    },
    readFile(path) {
      if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
      return Buffer.from(files.get(path));
    },
    stat(path) {
      if (!stats.has(path)) throw new Error(`ENOENT: ${path}`);
      return { mtimeMs: stats.get(path) };
    },
    now: () => Date.now(),
    require() {
      throw new Error('not used in this test');
    },
    env: {},
    repoRoot: '/srv/apps/postmill/postmill-app',
    nodeVersion: 'v24.22.1',
    hostname: 'host-2',
    ...overrides,
  };
}

function procStat(pid, startTicks) {
  return `${pid} (node) S ${Array(18).fill('0').join(' ')} ${startTicks} 0\n`;
}

function activeUnitResponse(pid = '4321') {
  return {
    status: 0,
    stdout: `MainPID=${pid}\nActiveState=active\nSubState=running\n`,
  };
}

const SYSTEMD_SHOW_COMMAND =
  'systemctl --user show -p MainPID -p ActiveState -p SubState postmill-backend.service';

test('verifyDeploy passes render/image, env-file Sentry and skips import', async () => {
  const deps = fakeDeps();
  deps.files.set(
    '/tmp/backend.env',
    'NEXT_PUBLIC_SENTRY_DSN=https://x\nSENTRY_RELEASE=abc123\nVIDEO_RENDER_PODMAN_ENABLED=true\n',
  );
  deps.responses.set('git rev-parse HEAD', () => ({ status: 0, stdout: 'abc123\n' }));
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({ status: 0 }));
  deps.responses.set('podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/postmill-render:latest', () => ({
    status: 0,
    stdout: 'deadbeefcafe|2026-12-11T00:00:00Z|1234\n',
  }));

  const summary = await verifyDeploy(
    {
      ...parseArgs([]),
      envFile: '/tmp/backend.env',
      skipImport: true,
      expectSha: 'abc123',
    },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.render.status, 'pass');
  assert.equal(summary.checks.sentry.status, 'pass');
  assert.equal(summary.checks.import.status, 'skip');
  assert.equal(summary.gitSha, 'abc123');
});

test('verifyDeploy skips the render check when Podman rendering is disabled', async () => {
  for (const value of [undefined, 'false', '0']) {
    const deps = fakeDeps();
    const lines = ['NODE_ENV=production'];
    if (value !== undefined) lines.push(`VIDEO_RENDER_PODMAN_ENABLED=${value}`);
    deps.files.set('/tmp/backend.env', `${lines.join('\n')}\n`);
    deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({
      status: null,
      error: new Error('spawnSync podman ENOENT'),
    }));

    const summary = await verifyDeploy(
      { ...parseArgs([]), envFile: '/tmp/backend.env', skipSentry: true, skipImport: true },
      deps,
    );

    assert.equal(summary.ok, true, String(value));
    assert.equal(summary.checks.render.status, 'skip', String(value));
    assert.match(summary.checks.render.detail, /in-process renderer/, String(value));
    assert.ok(!deps.calls.some((call) => call.startsWith('podman ')), String(value));
  }
});

test('verifyDeploy fails when the render image is missing and no build was requested', async () => {
  const deps = fakeDeps();
  deps.files.set('/tmp/backend.env', 'VIDEO_RENDER_PODMAN_ENABLED=true\n');
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({ status: 1 }));

  const summary = await verifyDeploy(
    { ...parseArgs([]), envFile: '/tmp/backend.env', skipSentry: true, skipImport: true },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.render.status, 'fail');
  assert.match(summary.checks.render.detail, /podman build/);
});

test('verifyDeploy rebuilds an existing render image when asked', async () => {
  const deps = fakeDeps();
  deps.files.set('/proc/4321/environ', 'NODE_ENV=production\0');
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => activeUnitResponse('4321'));
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({ status: 0 }));
  deps.responses.set(
    'podman build -f docker/Containerfile.render -t localhost/postmill-render:latest .',
    () => ({ status: 0 }),
  );
  deps.responses.set('podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/postmill-render:latest', () => ({
    status: 0,
    stdout: 'deadbeefcafe|2026-12-11T00:00:00Z|1234\n',
  }));

  const summary = await verifyDeploy(
    { ...parseArgs([]), buildRenderImage: true, skipSentry: true, skipImport: true },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.ok(deps.calls.some((call) => call.startsWith('podman build ')));
});

test('verifyDeploy fails when podman image inspect exits nonzero', async () => {
  const deps = fakeDeps();
  deps.files.set('/tmp/backend.env', 'VIDEO_RENDER_PODMAN_ENABLED=true\n');
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({ status: 0 }));
  deps.responses.set('podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/postmill-render:latest', () => ({
    status: 125,
    stderr: 'Error: storage is corrupted\n',
  }));

  const summary = await verifyDeploy(
    { ...parseArgs([]), envFile: '/tmp/backend.env', skipSentry: true, skipImport: true },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.render.status, 'fail');
  assert.match(summary.checks.render.detail, /inspect.*failed \(exit 125\)/);
  assert.match(summary.checks.render.detail, /storage is corrupted/);
});

test('verifyDeploy fails when podman image inspect returns an error', async () => {
  const deps = fakeDeps();
  deps.files.set('/tmp/backend.env', 'VIDEO_RENDER_PODMAN_ENABLED=true\n');
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({ status: 0 }));
  deps.responses.set('podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/postmill-render:latest', () => ({
    status: null,
    error: new Error('spawnSync podman EACCES'),
  }));

  const summary = await verifyDeploy(
    { ...parseArgs([]), envFile: '/tmp/backend.env', skipSentry: true, skipImport: true },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.render.status, 'fail');
  assert.match(summary.checks.render.detail, /inspect.*spawnSync podman EACCES/);
});

test('verifyDeploy fails when podman image inspect returns no image ID', async () => {
  const deps = fakeDeps();
  deps.files.set('/tmp/backend.env', 'VIDEO_RENDER_PODMAN_ENABLED=true\n');
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({ status: 0 }));
  deps.responses.set('podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/postmill-render:latest', () => ({
    status: 0,
    stdout: '\n',
  }));

  const summary = await verifyDeploy(
    { ...parseArgs([]), envFile: '/tmp/backend.env', skipSentry: true, skipImport: true },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.render.status, 'fail');
  assert.match(summary.checks.render.detail, /no image ID/);
});

test('verifyDeploy lets the process environment override repo .env values', async () => {
  const deps = fakeDeps();
  deps.files.set(
    '/srv/apps/postmill/postmill-app/.env',
    'NEXT_PUBLIC_SENTRY_DSN=https://x\nSENTRY_RELEASE=old\n',
  );
  deps.files.set('/proc/4321/environ', 'NODE_ENV=production\0SENTRY_RELEASE=abc123\0');
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => activeUnitResponse('4321'));

  const summary = await verifyDeploy(
    { ...parseArgs([]), skipRender: true, skipImport: true, expectSha: 'abc123' },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.sentry.status, 'pass');
  assert.equal(summary.checks.sentry.release, 'abc123');
  assert.match(summary.checks.sentry.source, /\/proc\/4321\/environ/);
  assert.match(summary.checks.sentry.source, /\/\.env$/);
});

test('verifyDeploy fails when the backend unit is not active (running)', async () => {
  const deps = fakeDeps();
  deps.files.set(
    '/srv/apps/postmill/postmill-app/.env',
    'NEXT_PUBLIC_SENTRY_DSN=https://x\nSENTRY_RELEASE=abc123\n',
  );
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => ({
    status: 0,
    stdout: 'MainPID=4321\nActiveState=activating\nSubState=auto-restart\n',
  }));

  const summary = await verifyDeploy(
    { ...parseArgs([]), skipRender: true, skipImport: true, expectSha: 'abc123' },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.sentry.status, 'fail');
  assert.match(summary.checks.sentry.detail, /not active \(running\)/);
  assert.match(summary.checks.sentry.detail, /ActiveState=activating/);
});

test('verifyDeploy fails when a stale process predates the freshly edited repo .env', async () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const deps = fakeDeps({ now: () => now });
  const envFile = '/srv/apps/postmill/postmill-app/.env';
  deps.files.set(
    envFile,
    'NEXT_PUBLIC_SENTRY_DSN=https://x\nSENTRY_RELEASE=abc123\n',
  );
  // The old process never had SENTRY_RELEASE in its environment; merging the
  // just-edited .env would otherwise make it look like the new release.
  deps.files.set('/proc/4321/environ', 'NODE_ENV=production\0');
  deps.files.set('/proc/4321/stat', procStat(4321, (100000 - 7200) * 100));
  deps.files.set('/proc/uptime', '100000.00 200000.00\n');
  deps.stats.set(envFile, now - 60 * 1000);
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => activeUnitResponse('4321'));

  const summary = await verifyDeploy(
    { ...parseArgs([]), skipRender: true, skipImport: true, expectSha: 'abc123' },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.sentry.status, 'fail');
  assert.match(summary.checks.sentry.detail, /started at .* before .*\.env was updated/);
  assert.match(summary.checks.sentry.detail, /Restart postmill-backend\.service/);
});

test('verifyDeploy passes when the backend restarted after .env and dist were updated', async () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const deps = fakeDeps({ now: () => now });
  const repoRoot = '/srv/apps/postmill/postmill-app';
  const envFile = `${repoRoot}/.env`;
  deps.files.set(
    envFile,
    'NEXT_PUBLIC_SENTRY_DSN=https://x\nSENTRY_RELEASE=abc123\n',
  );
  deps.files.set('/proc/4321/environ', 'NODE_ENV=production\0');
  deps.files.set('/proc/4321/stat', procStat(4321, (100000 - 30) * 100));
  deps.files.set('/proc/uptime', '100000.00 200000.00\n');
  deps.stats.set(envFile, now - 120 * 1000);
  deps.stats.set(`${repoRoot}/apps/backend/dist`, now - 90 * 1000);
  deps.stats.set(`${repoRoot}/apps/backend/dist/apps/backend/src/main.js`, now - 90 * 1000);
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => activeUnitResponse('4321'));

  const summary = await verifyDeploy(
    { ...parseArgs([]), skipRender: true, skipImport: true, expectSha: 'abc123' },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.sentry.status, 'pass');
  assert.equal(summary.checks.sentry.release, 'abc123');
});

test('verifyDeploy fails when the backend process predates the backend dist build', async () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const deps = fakeDeps({ now: () => now });
  const repoRoot = '/srv/apps/postmill/postmill-app';
  const envFile = `${repoRoot}/.env`;
  deps.files.set(
    envFile,
    'NEXT_PUBLIC_SENTRY_DSN=https://x\nSENTRY_RELEASE=abc123\n',
  );
  deps.files.set('/proc/4321/environ', 'NODE_ENV=production\0');
  deps.files.set('/proc/4321/stat', procStat(4321, (100000 - 7200) * 100));
  deps.files.set('/proc/uptime', '100000.00 200000.00\n');
  deps.stats.set(envFile, now - 3 * 60 * 60 * 1000);
  deps.stats.set(`${repoRoot}/apps/backend/dist`, now - 60 * 1000);
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => activeUnitResponse('4321'));

  const summary = await verifyDeploy(
    { ...parseArgs([]), skipRender: true, skipImport: true, expectSha: 'abc123' },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.sentry.status, 'fail');
  assert.match(summary.checks.sentry.detail, /before apps\/backend\/dist was updated/);
});

function staleBackendWithConfiguredRenderImage(now) {
  const deps = fakeDeps({ now: () => now });
  const repoRoot = '/srv/apps/postmill/postmill-app';
  const envFile = `${repoRoot}/.env`;
  deps.files.set(
    envFile,
    'NODE_ENV=production\nVIDEO_RENDER_PODMAN_ENABLED=true\n' +
      'VIDEO_RENDER_IMAGE=localhost/custom-render:release\n',
  );
  deps.files.set('/proc/4321/environ', 'NODE_ENV=production\0');
  deps.files.set('/proc/4321/stat', procStat(4321, (100000 - 7200) * 100));
  deps.files.set('/proc/uptime', '100000.00 200000.00\n');
  deps.stats.set(envFile, now - 60 * 1000);
  deps.stats.set(`${repoRoot}/apps/backend/dist`, now - 30 * 1000);
  deps.stats.set(`${repoRoot}/apps/backend/dist/apps/backend/src/main.js`, now - 30 * 1000);
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => activeUnitResponse('4321'));
  deps.responses.set(
    'podman image exists localhost/custom-render:release',
    () => ({ status: 0 }),
  );
  deps.responses.set(
    'podman build -f docker/Containerfile.render -t localhost/custom-render:release .',
    () => ({ status: 0 }),
  );
  deps.responses.set(
    'podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/custom-render:release',
    () => ({ status: 0, stdout: 'customimageid|2026-12-11T00:00:00Z|1234\n' }),
  );
  return deps;
}

test('verifyDeploy builds the configured render image before restart while the backend process is stale', async () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const deps = staleBackendWithConfiguredRenderImage(now);

  const summary = await verifyDeploy(
    {
      ...parseArgs(['--build-render-image']),
      skipSentry: true,
      skipImport: true,
    },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.render.status, 'pass');
  assert.equal(summary.checks.render.image, 'localhost/custom-render:release');
  assert.ok(
    deps.calls.includes(
      'podman build -f docker/Containerfile.render -t localhost/custom-render:release .',
    ),
  );
  assert.ok(!deps.calls.some((call) => call.includes('localhost/postmill-render:latest')));
});

test('verifyDeploy builds and verifies the render image while the backend unit is stopped with --skip-sentry', async () => {
  const deps = fakeDeps();
  const envFile = '/srv/apps/postmill/postmill-app/.env';
  deps.files.set(
    envFile,
    'VIDEO_RENDER_PODMAN_ENABLED=true\nVIDEO_RENDER_IMAGE=localhost/custom-render:release\n',
  );
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => ({
    status: 0,
    stdout: 'MainPID=0\nActiveState=inactive\nSubState=dead\n',
  }));
  let existsCalls = 0;
  deps.responses.set('podman image exists localhost/custom-render:release', () => ({
    status: existsCalls++ === 0 ? 1 : 0,
  }));
  deps.responses.set(
    'podman build -f docker/Containerfile.render -t localhost/custom-render:release .',
    () => ({ status: 0 }),
  );
  deps.responses.set(
    'podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/custom-render:release',
    () => ({ status: 0, stdout: 'customimageid|2026-12-11T00:00:00Z|1234\n' }),
  );

  const summary = await verifyDeploy(
    {
      ...parseArgs(['--build-render-image', '--skip-sentry']),
      skipImport: true,
    },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.render.status, 'pass');
  assert.equal(summary.checks.render.image, 'localhost/custom-render:release');
  assert.equal(summary.checks.sentry.status, 'skip');
  assert.ok(
    deps.calls.includes(
      'podman build -f docker/Containerfile.render -t localhost/custom-render:release .',
    ),
  );
  assert.ok(!deps.calls.some((call) => call.includes('/proc/')));
});

test('verifyDeploy render check does not enforce process freshness when Sentry is skipped', async () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const deps = staleBackendWithConfiguredRenderImage(now);

  const summary = await verifyDeploy(
    {
      ...parseArgs([]),
      skipSentry: true,
      skipImport: true,
    },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.render.status, 'pass');
  assert.equal(summary.checks.render.image, 'localhost/custom-render:release');
});

test('verifyDeploy fails loudly when render config cannot be resolved even with --build-render-image', async () => {
  const deps = fakeDeps();
  deps.responses.set(SYSTEMD_SHOW_COMMAND, () => ({
    status: 0,
    stdout: 'MainPID=4321\nActiveState=inactive\nSubState=dead\n',
  }));

  const summary = await verifyDeploy(
    {
      ...parseArgs(['--build-render-image']),
      skipSentry: true,
      skipImport: true,
    },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.render.status, 'fail');
  assert.match(summary.checks.render.detail, /Could not resolve backend render configuration/);
  assert.match(summary.checks.render.detail, /Could not read .*\/\.env/);
  assert.ok(!deps.calls.some((call) => call.startsWith('podman ')));
});

test('verifyDeploy builds when asked even if Podman rendering is disabled', async () => {
  const deps = fakeDeps();
  deps.files.set('/tmp/backend.env', 'VIDEO_RENDER_PODMAN_ENABLED=false\n');
  let existsCalls = 0;
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({
    status: existsCalls++ === 0 ? 1 : 0,
  }));
  deps.responses.set(
    'podman build -f docker/Containerfile.render -t localhost/postmill-render:latest .',
    () => ({ status: 0 }),
  );
  deps.responses.set('podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/postmill-render:latest', () => ({
    status: 0,
    stdout: 'deadbeefcafe|2026-12-11T00:00:00Z|1234\n',
  }));

  const summary = await verifyDeploy(
    {
      ...parseArgs([]),
      envFile: '/tmp/backend.env',
      buildRenderImage: true,
      skipSentry: true,
      skipImport: true,
    },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.render.status, 'pass');
  assert.ok(deps.calls.some((call) => call.startsWith('podman build ')));
  assert.equal(existsCalls, 2);
});

test('verifyDeploy checks the backend env-file render image when the default is absent', async () => {
  const deps = fakeDeps();
  deps.files.set(
    '/tmp/backend.env',
    'VIDEO_RENDER_PODMAN_ENABLED=true\nVIDEO_RENDER_IMAGE=localhost/custom-render:release\n',
  );
  deps.responses.set('podman image exists localhost/custom-render:release', () => ({ status: 0 }));
  deps.responses.set(
    'podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/custom-render:release',
    () => ({ status: 0, stdout: 'customimageid|2026-12-11T00:00:00Z|1234\n' }),
  );
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({ status: 1 }));

  const summary = await verifyDeploy(
    { ...parseArgs([]), envFile: '/tmp/backend.env', skipSentry: true, skipImport: true },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.render.status, 'pass');
  assert.equal(summary.checks.render.image, 'localhost/custom-render:release');
  assert.ok(deps.calls.includes('podman image exists localhost/custom-render:release'));
  assert.ok(
    deps.calls.includes(
      'podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/custom-render:release',
    ),
  );
  assert.ok(!deps.calls.some((call) => call.includes('localhost/postmill-render:latest')));
});

test('verifyDeploy fails when the backend env-file render image is absent even if the default exists', async () => {
  const deps = fakeDeps();
  deps.files.set(
    '/tmp/backend.env',
    'VIDEO_RENDER_PODMAN_ENABLED=true\nVIDEO_RENDER_IMAGE=localhost/custom-render:release\n',
  );
  deps.responses.set('podman image exists localhost/custom-render:release', () => ({ status: 1 }));
  deps.responses.set('podman image exists localhost/postmill-render:latest', () => ({ status: 0 }));
  deps.responses.set(
    'podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/postmill-render:latest',
    () => ({ status: 0, stdout: 'defaultimageid|2026-12-11T00:00:00Z|1234\n' }),
  );

  const summary = await verifyDeploy(
    { ...parseArgs([]), envFile: '/tmp/backend.env', skipSentry: true, skipImport: true },
    deps,
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.render.status, 'fail');
  assert.match(summary.checks.render.detail, /localhost\/custom-render:release is missing/);
  assert.ok(!deps.calls.some((call) => call.includes('localhost/postmill-render:latest')));
});

test('verifyDeploy builds and inspects the backend env-file render image', async () => {
  const deps = fakeDeps();
  deps.files.set(
    '/tmp/backend.env',
    'VIDEO_RENDER_PODMAN_ENABLED=true\nVIDEO_RENDER_IMAGE=localhost/custom-render:release\n',
  );
  let existsCalls = 0;
  deps.responses.set('podman image exists localhost/custom-render:release', () => ({
    status: existsCalls++ === 0 ? 1 : 0,
  }));
  deps.responses.set(
    'podman build -f docker/Containerfile.render -t localhost/custom-render:release .',
    () => ({ status: 0 }),
  );
  deps.responses.set(
    'podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/custom-render:release',
    () => ({ status: 0, stdout: 'customimageid|2026-12-11T00:00:00Z|1234\n' }),
  );

  const summary = await verifyDeploy(
    {
      ...parseArgs([]),
      envFile: '/tmp/backend.env',
      buildRenderImage: true,
      skipSentry: true,
      skipImport: true,
    },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.render.status, 'pass');
  assert.equal(summary.checks.render.image, 'localhost/custom-render:release');
  assert.ok(deps.calls.includes('podman build -f docker/Containerfile.render -t localhost/custom-render:release .'));
  assert.ok(!deps.calls.some((call) => call.includes('localhost/postmill-render:latest')));
});

test('verifyDeploy lets an explicit --render-image override the backend render image', async () => {
  const deps = fakeDeps();
  deps.files.set(
    '/tmp/backend.env',
    'VIDEO_RENDER_PODMAN_ENABLED=true\nVIDEO_RENDER_IMAGE=localhost/custom-render:release\n',
  );
  deps.responses.set('podman image exists localhost/explicit-render:release', () => ({ status: 0 }));
  deps.responses.set(
    'podman image inspect --format {{.Id}}|{{.Created}}|{{.Size}} localhost/explicit-render:release',
    () => ({ status: 0, stdout: 'explicitimageid|2026-12-11T00:00:00Z|1234\n' }),
  );

  const summary = await verifyDeploy(
    {
      ...parseArgs(['--render-image', 'localhost/explicit-render:release']),
      envFile: '/tmp/backend.env',
      skipSentry: true,
      skipImport: true,
    },
    deps,
  );

  assert.equal(summary.ok, true);
  assert.equal(summary.checks.render.image, 'localhost/explicit-render:release');
  assert.ok(!deps.calls.some((call) => call.includes('localhost/custom-render:release')));
});

test('formatHuman summarises every check', () => {
  const text = formatHuman({
    ok: false,
    node: 'v24.22.1',
    host: 'host-2',
    gitSha: 'abc123',
    checks: {
      render: { status: 'pass', detail: 'image present' },
      sentry: { status: 'fail', detail: 'release missing' },
      import: { status: 'skip', detail: 'skipped' },
    },
  });

  assert.match(text, /\[ok\] render image: image present/);
  assert.match(text, /\[FAIL\] sentry release: release missing/);
  assert.match(text, /\[skip\] import chunks: skipped/);
  assert.match(text, /NOT met/);
});
