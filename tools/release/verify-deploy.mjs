#!/usr/bin/env node
/**
 * verify-deploy.mjs
 *
 * Verifies the production-host prerequisites that are not covered by the app's
 * unit tests:
 *
 *   1. The Podman render image exists (optionally build it first).
 *   2. Unless --skip-sentry is set, the backend unit is active (running), its
 *      process started after the repo .env and backend dist were last written,
 *      and it has SENTRY_RELEASE set.
 *   3. Import chunks up to the DTO's 12 MiB character bound validate cleanly on
 *      this host's Node runtime, through the same ValidationPipe options the
 *      backend uses.
 *
 * Run it on the production host as the backend's user, from the deployed
 * checkout:
 *
 *   node tools/release/verify-deploy.mjs \
 *     --build-render-image \
 *     --expect-sha "$(git rev-parse HEAD)"
 *
 * Exit codes:
 *   0  every selected check passed (skips/warnings do not fail the run)
 *   1  at least one selected check failed
 *   2  invalid CLI usage
 *
 * The only mutating action is `--build-render-image`; every other check is
 * read-only. It never touches the database and never triggers a render or an
 * outbound Sentry event.
 */

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RENDER_IMAGE = 'localhost/postmill-render:latest';
export const DEFAULT_BACKEND_UNIT = 'postmill-backend.service';
export const IMPORT_CHUNK_MAX_BASE64_LENGTH = 12 * 1024 * 1024;

const LINUX_CLOCK_TICKS_PER_SECOND = 100;
const BACKEND_DIST_RELATIVE_PATH = 'apps/backend/dist';
const BACKEND_ENTRY_RELATIVE_PATH = 'apps/backend/dist/apps/backend/src/main.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const IMPORT_DTO_PATH = join(
  REPO_ROOT,
  'apps/backend/dist/libraries/nestjs-libraries/src/dtos/org-portability/org-import-upload.dto.js',
);

/**
 * Mirror isPodmanRenderEnabled() in render-config.ts: Podman rendering is
 * opt-in only for "true" or "1" (case-insensitive); anything else uses the
 * default in-process renderer.
 */
export function isPodmanRenderEnabled(env) {
  const raw = String(env?.VIDEO_RENDER_PODMAN_ENABLED ?? '').toLowerCase();
  return raw === 'true' || raw === '1';
}

export function parseArgs(argv) {
  const options = {
    json: false,
    help: false,
    buildRenderImage: false,
    expectSha: undefined,
    backendPid: undefined,
    backendUnit: DEFAULT_BACKEND_UNIT,
    renderImage: process.env.VIDEO_RENDER_IMAGE || DEFAULT_RENDER_IMAGE,
    renderImageExplicit: false,
    skipRender: false,
    skipSentry: false,
    skipImport: false,
    envFile: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--json':
        options.json = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--build-render-image':
        options.buildRenderImage = true;
        break;
      case '--skip-render':
        options.skipRender = true;
        break;
      case '--skip-sentry':
        options.skipSentry = true;
        break;
      case '--skip-import':
        options.skipImport = true;
        break;
      case '--expect-sha':
        options.expectSha = requireValue(argv, ++i, arg);
        break;
      case '--backend-pid':
        options.backendPid = requireValue(argv, ++i, arg);
        break;
      case '--backend-unit':
        options.backendUnit = requireValue(argv, ++i, arg);
        break;
      case '--render-image':
        options.renderImage = requireValue(argv, ++i, arg);
        options.renderImageExplicit = true;
        break;
      case '--env-file':
        options.envFile = requireValue(argv, ++i, arg);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function requireValue(argv, index, flag) {
  const value = argv[index];
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function usage() {
  return `Usage: node tools/release/verify-deploy.mjs [options]

Options:
  --build-render-image   Build (or rebuild) the Podman render image before checking it.
  --expect-sha <sha>     Fail unless SENTRY_RELEASE matches this git SHA/tag.
  --backend-pid <pid>    Backend PID to inspect (default: the user unit's MainPID).
  --backend-unit <unit>  systemd --user unit (default: ${DEFAULT_BACKEND_UNIT}).
  --render-image <name>  Render image to check (default: backend VIDEO_RENDER_IMAGE,
                         then verifier VIDEO_RENDER_IMAGE, then ${DEFAULT_RENDER_IMAGE}).
  --env-file <path>      Read backend env from a file instead of the running
                         process (skips the unit/process freshness checks).
  --skip-render          Do not check the render image.
  --skip-sentry          Do not check SENTRY_RELEASE or backend process freshness.
                         If the backend unit is not running, render configuration
                         falls back to the repo .env.
  --skip-import          Do not check import chunk validation.
  --json                 Print a machine-readable summary.
  -h, --help             Show this help.

Run as the backend's user from the deployed checkout. See
CONTRIBUTING.md ("Production deploy verification").`;
}

/**
 * Parse the NUL-separated block from /proc/<pid>/environ, or a dotenv-style
 * file, into a plain object. Later entries win, matching dotenv behaviour.
 */
export function parseEnvBlock(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  const env = {};
  const separator = text.includes('\0') ? '\0' : '\n';

  for (const entry of text.split(separator)) {
    if (!entry) continue;
    const line = separator === '\n' ? entry.trim() : entry;
    if (!line || (separator === '\n' && line.startsWith('#'))) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1);
    if (separator === '\n' && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }

  return env;
}

export function parseSystemctlShow(output) {
  const properties = {};
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    properties[line.slice(0, equals).trim()] = line.slice(equals + 1).trim();
  }
  return properties;
}

/**
 * Read field 22 (starttime in clock ticks since boot) from /proc/<pid>/stat.
 * The comm field is parenthesised and may contain spaces or parentheses, so
 * parse from the last ')' instead of splitting the whole line.
 */
export function parseProcStartTicks(statText) {
  const text = String(statText ?? '');
  const commEnd = text.lastIndexOf(')');
  if (commEnd < 0) return undefined;
  const fields = text.slice(commEnd + 1).trim().split(/\s+/);
  const ticks = Number(fields[19]);
  return Number.isFinite(ticks) ? ticks : undefined;
}

export function parseProcUptimeSeconds(uptimeText) {
  const first = String(uptimeText ?? '').trim().split(/\s+/)[0];
  if (!first) return undefined;
  const seconds = Number(first);
  return Number.isFinite(seconds) ? seconds : undefined;
}

const MIN_SHA_ABBREVIATION_LENGTH = 7;
const HEX_SHA_PATTERN = /^[0-9a-f]+$/i;

/**
 * Match a reported Sentry release against the expected revision. Tags must
 * match exactly; only hex git SHAs may match by abbreviation, and only when
 * the shorter value is at least 7 characters so a stale `v1` or `abc` cannot
 * validate a different release.
 */
export function sentryReleaseMatches(release, expected) {
  if (release === expected) return true;
  if (!HEX_SHA_PATTERN.test(release) || !HEX_SHA_PATTERN.test(expected)) return false;

  const lowerRelease = release.toLowerCase();
  const lowerExpected = expected.toLowerCase();
  const shorterLength = Math.min(lowerRelease.length, lowerExpected.length);
  if (shorterLength < MIN_SHA_ABBREVIATION_LENGTH) return false;

  return (
    lowerRelease.startsWith(lowerExpected) || lowerExpected.startsWith(lowerRelease)
  );
}

/**
 * Decide whether the backend environment would produce Sentry events tagged
 * with the deployed release.
 */
export function evaluateSentryEnv(env, { expectSha } = {}) {
  if (env.DEV_DISABLE_SENTRY === 'true' || env.DEV_DISABLE_SENTRY === '1') {
    return {
      status: 'skip',
      detail: `Sentry is disabled (DEV_DISABLE_SENTRY=${env.DEV_DISABLE_SENTRY}); no release to verify.`,
    };
  }

  if (!env.NEXT_PUBLIC_SENTRY_DSN) {
    return {
      status: 'skip',
      detail: 'Sentry is disabled (NEXT_PUBLIC_SENTRY_DSN is not set); no release to verify.',
    };
  }

  const release = (env.SENTRY_RELEASE || '').trim();
  if (!release) {
    return {
      status: 'fail',
      detail:
        'SENTRY_RELEASE is not set in the backend environment, so Sentry events carry no release. ' +
        `Set SENTRY_RELEASE to the deployed git SHA in the ${DEFAULT_BACKEND_UNIT} unit and restart.`,
    };
  }

  if (expectSha) {
    const expected = String(expectSha).trim();
    if (!sentryReleaseMatches(release, expected)) {
      return {
        status: 'fail',
        release,
        detail: `SENTRY_RELEASE=${release} does not match the deployed revision ${expected}.`,
      };
    }
  }

  return {
    status: 'pass',
    release,
    detail: `SENTRY_RELEASE=${release}`,
  };
}

/**
 * Build the chunk cases the DTO must accept/reject. The valid cases are all
 * base64 alphabet characters, which is enough to exercise the validator; the
 * production payloads are random bytes but validate identically.
 */
export function buildImportChunkCases(maxLength = IMPORT_CHUNK_MAX_BASE64_LENGTH) {
  const base64Length = (bytes) => Math.ceil(bytes / 3) * 4;

  return [
    { name: '≈3 MiB bytes (4.2M chars)', data: 'A'.repeat(base64Length(3 * 1024 * 1024)), expect: 'accept' },
    { name: '≈8 MiB bytes (11.2M chars)', data: 'A'.repeat(base64Length(8 * 1024 * 1024)), expect: 'accept' },
    { name: `${maxLength} chars (upper bound)`, data: 'A'.repeat(maxLength), expect: 'accept' },
    { name: 'upper bound + 4 chars', data: 'A'.repeat(maxLength + 4), expect: 'reject' },
    { name: 'upper bound with one invalid char', data: `${'A'.repeat(maxLength - 1)}!`, expect: 'reject' },
    { name: 'length not a multiple of four', data: 'AAA', expect: 'reject' },
    { name: 'too much padding', data: 'A===', expect: 'reject' },
    { name: 'interior padding', data: 'AA=A', expect: 'reject' },
  ];
}

/**
 * Reduce ValidationPipe outcomes to pass/fail. `stack-overflow` is the
 * production failure mode (a RangeError surfaced as a 500) and must never be
 * treated as a normal rejection.
 */
export function evaluateImportResults(results) {
  const failures = [];

  for (const result of results) {
    if (result.expect === 'accept' && result.outcome !== 'accept') {
      failures.push(`${result.name}: expected accept, got ${result.outcome}${result.message ? ` (${result.message})` : ''}`);
    } else if (result.expect === 'reject' && result.outcome !== 'reject') {
      failures.push(`${result.name}: expected a 400 rejection, got ${result.outcome}${result.message ? ` (${result.message})` : ''}`);
    }
  }

  return {
    status: failures.length === 0 ? 'pass' : 'fail',
    detail:
      failures.length === 0
        ? `${results.length}/${results.length} chunk cases behaved correctly on ${process.version}`
        : failures.join('; '),
    results,
  };
}

function runCommand(command, args, { cwd = REPO_ROOT, env = process.env } = {}) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error,
  };
}

/**
 * Resolve the render image the backend actually uses. An explicit
 * --render-image always wins; otherwise the merged backend environment's
 * VIDEO_RENDER_IMAGE is authoritative, with the verifier environment/default
 * as the fallback when no backend image is configured or resolvable.
 */
export function resolveRenderImage(options, backendEnv) {
  if (options.renderImageExplicit) return options.renderImage;
  const backendImage = String(backendEnv?.backend?.env?.VIDEO_RENDER_IMAGE ?? '').trim();
  if (backendImage) return backendImage;
  return options.renderImage || process.env.VIDEO_RENDER_IMAGE || DEFAULT_RENDER_IMAGE;
}

async function checkRenderImage(options, deps, backendEnv) {
  if (options.skipRender) {
    return { status: 'skip', detail: 'Render image check skipped (--skip-render).' };
  }

  if (backendEnv.error) {
    return {
      status: 'fail',
      detail: `Could not resolve backend render configuration: ${backendEnv.error.message}`,
    };
  }

  if (!options.buildRenderImage) {
    if (!isPodmanRenderEnabled(backendEnv.backend.env)) {
      return {
        status: 'skip',
        detail:
          'Render image check skipped: backend uses the in-process renderer ' +
          '(VIDEO_RENDER_PODMAN_ENABLED is not true/1).',
      };
    }
  }

  const image = resolveRenderImage(options, backendEnv);
  const exists = deps.run('podman', ['image', 'exists', image]);
  if (exists.error) {
    return { status: 'fail', detail: `podman is not available: ${exists.error.message}` };
  }

  if (exists.status !== 0 && exists.status !== 1) {
    return {
      status: 'fail',
      detail:
        `podman image exists ${image} failed (exit ${exists.status}): ` +
        `${(exists.stderr || exists.stdout).trim().slice(-1200)}`,
    };
  }

  if (exists.status !== 0 && !options.buildRenderImage) {
    return {
      status: 'fail',
      detail:
        `Render image ${image} is missing. Build it as the backend user:\n` +
        `  podman build -f docker/Containerfile.render -t ${image} .\n` +
        'or re-run this script with --build-render-image.',
    };
  }

  if (exists.status !== 0 || options.buildRenderImage) {
    const build = deps.run('podman', ['build', '-f', 'docker/Containerfile.render', '-t', image, '.'], {
      cwd: deps.repoRoot,
    });
    if (build.status !== 0) {
      return {
        status: 'fail',
        detail: `podman build failed (exit ${build.status}): ${(build.stderr || build.stdout).trim().slice(-1200)}`,
      };
    }

    const rebuilt = deps.run('podman', ['image', 'exists', image]);
    if (rebuilt.status !== 0) {
      return { status: 'fail', detail: `podman build completed but ${image} still does not exist.` };
    }
  }

  const inspect = deps.run('podman', [
    'image',
    'inspect',
    '--format',
    '{{.Id}}|{{.Created}}|{{.Size}}',
    image,
  ]);
  if (inspect.error) {
    return {
      status: 'fail',
      detail: `podman image inspect ${image} failed: ${inspect.error.message}`,
    };
  }
  if (inspect.status !== 0) {
    return {
      status: 'fail',
      detail:
        `podman image inspect ${image} failed (exit ${inspect.status}): ` +
        `${(inspect.stderr || inspect.stdout).trim().slice(-1200)}`,
    };
  }

  const [id, created, size] = (inspect.stdout || '').trim().split('|');
  if (!id) {
    return { status: 'fail', detail: `podman image inspect ${image} returned no image ID.` };
  }

  return {
    status: 'pass',
    image,
    imageId: id,
    created,
    size,
    detail: `${image} (${id.slice(0, 12)}, created ${created})`,
  };
}

function readMtimeMs(deps, path) {
  try {
    const stats = typeof deps.stat === 'function' ? deps.stat(path) : undefined;
    return Number.isFinite(stats?.mtimeMs) ? stats.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fail closed when the live backend process predates the env or build files
 * it is supposed to be running. dotenv values do not appear in /proc environ,
 * so a just-edited .env could otherwise make a stale process look current.
 */
function assertBackendProcessCurrent({ pid, envFile, envFileRead, options, deps }) {
  const monitored = [];

  if (envFileRead) {
    const mtimeMs = readMtimeMs(deps, envFile);
    if (mtimeMs !== undefined) {
      monitored.push({ label: envFile, path: envFile, mtimeMs });
    }
  }

  for (const relativePath of [BACKEND_DIST_RELATIVE_PATH, BACKEND_ENTRY_RELATIVE_PATH]) {
    const path = join(deps.repoRoot, relativePath);
    const mtimeMs = readMtimeMs(deps, path);
    if (mtimeMs !== undefined) {
      monitored.push({ label: relativePath, path, mtimeMs });
    }
  }

  if (monitored.length === 0) return;

  let statText;
  try {
    statText = deps.readFile(`/proc/${pid}/stat`);
  } catch (error) {
    throw new Error(
      `Could not read /proc/${pid}/stat to verify the running backend process: ${error.message}`,
    );
  }
  const startTicks = parseProcStartTicks(statText);

  let uptimeText;
  try {
    uptimeText = deps.readFile('/proc/uptime');
  } catch (error) {
    throw new Error(
      `Could not read /proc/uptime to verify the running backend process: ${error.message}`,
    );
  }
  const uptimeSeconds = parseProcUptimeSeconds(uptimeText);
  if (startTicks === undefined || uptimeSeconds === undefined) {
    throw new Error(
      `Could not determine the start time of backend process ${pid} from /proc/${pid}/stat.`,
    );
  }

  const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
  const processStartMs =
    nowMs - (uptimeSeconds - startTicks / LINUX_CLOCK_TICKS_PER_SECOND) * 1000;
  const stale = monitored
    .filter((file) => file.mtimeMs > processStartMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];

  if (stale) {
    throw new Error(
      `Backend process ${pid} started at ${new Date(processStartMs).toISOString()}, before ` +
        `${stale.label} was updated at ${new Date(stale.mtimeMs).toISOString()}. ` +
        `Restart ${options.backendUnit} and re-run; the running process does not have the latest environment/build.`,
    );
  }
}

/**
 * While the backend is stopped (for example during the migration step of an
 * upgrade), render configuration only needs the repo .env. Running-unit and
 * process-freshness checks belong to Sentry release verification.
 */
function readStoppedBackendEnv(deps, reason) {
  const envFile = join(deps.repoRoot, '.env');
  try {
    return {
      source: envFile,
      env: parseEnvBlock(deps.readFile(envFile)),
      envFile,
      envFileRead: true,
    };
  } catch (error) {
    throw new Error(
      `${reason} Could not read ${envFile} for render configuration: ${error.message}. ` +
        'Pass --env-file <path> to read render configuration from another file.',
    );
  }
}

function resolveBackendEnv(options, deps) {
  if (options.envFile) {
    return {
      source: options.envFile,
      env: parseEnvBlock(deps.readFile(options.envFile)),
    };
  }

  let pid = options.backendPid;
  if (!pid) {
    const show = deps.run('systemctl', [
      '--user',
      'show',
      '-p',
      'MainPID',
      '-p',
      'ActiveState',
      '-p',
      'SubState',
      options.backendUnit,
    ]);
    if (show.error) {
      const reason = `Could not query ${options.backendUnit}: ${show.error.message}`;
      if (options.skipSentry) return readStoppedBackendEnv(deps, reason);
      throw new Error(reason);
    }
    if (show.status !== 0) {
      const reason =
        `Could not query ${options.backendUnit} (exit ${show.status}): ` +
        `${(show.stderr || show.stdout).trim().slice(-1200)}`;
      if (options.skipSentry) return readStoppedBackendEnv(deps, reason);
      throw new Error(reason);
    }

    const properties = parseSystemctlShow(show.stdout);
    const activeState = properties.ActiveState || 'unknown';
    const subState = properties.SubState || 'unknown';
    if (activeState !== 'active' || subState !== 'running') {
      const reason =
        `${options.backendUnit} is not active (running): ActiveState=${activeState}, ` +
        `SubState=${subState}.`;
      if (options.skipSentry) return readStoppedBackendEnv(deps, reason);
      throw new Error(`${reason} Start or restart it and re-run.`);
    }

    pid = (properties.MainPID || '').trim();
    if (!pid || pid === '0') {
      const reason = `${options.backendUnit} has no MainPID. Is the user unit running?`;
      if (options.skipSentry) return readStoppedBackendEnv(deps, reason);
      throw new Error(
        `${reason} ` +
        'Pass --backend-pid or --env-file to inspect a different process.',
      );
    }
  }

  const envFile = join(deps.repoRoot, '.env');
  let fileEnv = {};
  let envFileRead = false;
  try {
    fileEnv = parseEnvBlock(deps.readFile(envFile));
    envFileRead = true;
  } catch {
    // No readable repo .env; the process environment is the only source.
  }

  return {
    source: envFileRead ? `/proc/${pid}/environ + ${envFile}` : `/proc/${pid}/environ`,
    pid: Number(pid),
    envFile,
    envFileRead,
    // dotenv does not override the process environment, and dotenv-cli spawns
    // node as a child, so values loaded from .env never appear in /proc.
    env: { ...fileEnv, ...parseEnvBlock(deps.readFile(`/proc/${pid}/environ`)) },
  };
}

async function checkSentryRelease(options, deps, backendEnv) {
  if (options.skipSentry) {
    return { status: 'skip', detail: 'Sentry release check skipped (--skip-sentry).' };
  }

  if (backendEnv.error) {
    return { status: 'fail', detail: backendEnv.error.message };
  }
  const backend = backendEnv.backend;

  // This freshness assertion belongs to release verification, not render
  // configuration: the documented pre-restart render-image build runs while
  // the previous backend process is still live and the new files are fresh.
  if (backend.pid) {
    try {
      assertBackendProcessCurrent({
        pid: backend.pid,
        envFile: backend.envFile,
        envFileRead: backend.envFileRead,
        options,
        deps,
      });
    } catch (error) {
      return { status: 'fail', detail: error.message };
    }
  }

  const result = evaluateSentryEnv(backend.env, { expectSha: options.expectSha });
  return {
    ...result,
    source: backend.source,
    pid: backend.pid,
    nodeEnv: backend.env.NODE_ENV,
    detail:
      result.status === 'pass'
        ? `${result.detail} (${backend.pid ? `backend pid ${backend.pid}` : `source: ${backend.source}`})`
        : `${result.detail} (source: ${backend.source})`,
  };
}

async function checkImportChunks(options, deps) {
  if (options.skipImport) {
    return { status: 'skip', detail: 'Import chunk check skipped (--skip-import).' };
  }

  if (!existsSync(IMPORT_DTO_PATH)) {
    return {
      status: 'fail',
      detail:
        `Backend build not found at ${IMPORT_DTO_PATH}. Run \`pnpm run build:backend\` ` +
        'in the deployed checkout, then re-run this check.',
    };
  }

  try {
    deps.require('reflect-metadata');
    const { ValidationPipe } = deps.require('@nestjs/common');
    const dto = deps.require(IMPORT_DTO_PATH);
    const maxLength = dto.IMPORT_CHUNK_MAX_BASE64_LENGTH ?? IMPORT_CHUNK_MAX_BASE64_LENGTH;

    const pipe = new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    const meta = { type: 'body', metatype: dto.ImportChunkDto };
    const results = [];

    for (const testCase of buildImportChunkCases(maxLength)) {
      try {
        await pipe.transform({ offset: 0, data: testCase.data }, meta);
        results.push({
          name: testCase.name,
          expect: testCase.expect,
          length: testCase.data.length,
          outcome: 'accept',
        });
      } catch (error) {
        const message = error?.message ?? String(error);
        const stackOverflow =
          error?.constructor?.name === 'RangeError' && /Maximum call stack/i.test(message);
        results.push({
          name: testCase.name,
          expect: testCase.expect,
          length: testCase.data.length,
          outcome: stackOverflow ? 'stack-overflow' : 'reject',
          message: stackOverflow ? 'RangeError: Maximum call stack size exceeded (would be a 500)' : undefined,
        });
      }
    }

    return evaluateImportResults(results);
  } catch (error) {
    return { status: 'fail', detail: `Import chunk check crashed: ${error?.stack ?? error}` };
  }
}

function gitRevision(deps) {
  const result = deps.run('git', ['rev-parse', 'HEAD'], { cwd: deps.repoRoot });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export async function verifyDeploy(options, deps = createDefaultDeps()) {
  const needsBackendEnv = !options.skipSentry || !options.skipRender;
  let backendEnv = {};
  if (needsBackendEnv) {
    try {
      backendEnv = { backend: resolveBackendEnv(options, deps) };
    } catch (error) {
      backendEnv = { error };
    }
  }

  const checks = {
    render: await checkRenderImage(options, deps, backendEnv),
    sentry: await checkSentryRelease(options, deps, backendEnv),
    import: await checkImportChunks(options, deps),
  };

  const failed = Object.entries(checks).filter(([, check]) => check.status === 'fail');
  const warned = Object.entries(checks).filter(([, check]) => check.status === 'warn');

  return {
    ok: failed.length === 0,
    node: deps.nodeVersion,
    host: deps.hostname,
    cwd: deps.repoRoot,
    gitSha: gitRevision(deps),
    expectedSha: options.expectSha,
    checks,
    failed: failed.map(([name]) => name),
    warned: warned.map(([name]) => name),
  };
}

export function createDefaultDeps() {
  return {
    run: runCommand,
    readFile: readFileSync,
    stat: statSync,
    now: () => Date.now(),
    require: createRequire(import.meta.url),
    env: process.env,
    repoRoot: REPO_ROOT,
    nodeVersion: process.version,
    hostname: hostname(),
  };
}

export function formatHuman(summary) {
  const labels = { render: 'render image', sentry: 'sentry release', import: 'import chunks' };
  const prefixes = { pass: '[ok]', fail: '[FAIL]', skip: '[skip]', warn: '[warn]' };
  const lines = [
    `Postmill deploy verification — node ${summary.node} on ${summary.host} (${summary.gitSha ?? 'unknown revision'})`,
  ];

  for (const [name, check] of Object.entries(summary.checks)) {
    lines.push(`${prefixes[check.status] ?? '[?]'} ${labels[name]}: ${check.detail}`);
  }

  lines.push(
    summary.ok
      ? 'Deploy prerequisites verified. Trigger one Designer video export as the final end-to-end check.'
      : 'Deploy prerequisites are NOT met; see the failures above.',
  );

  return lines.join('\n');
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`verify-deploy: ${error.message}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  const deps = createDefaultDeps();
  const summary = await verifyDeploy(options, deps);

  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(formatHuman(summary));
  }

  if (!summary.ok) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
