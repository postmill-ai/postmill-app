import assert from 'node:assert/strict';
import test from 'node:test';
import { checkVendoredLockfileSync } from './check-vendored-lockfile-sync.mjs';

const REPOSITORY = 'postmill-ai/postmill-app';
const FILES = [
  'tools/check-lockfile-policy.mjs',
  'tools/lockfile-yaml.mjs',
  'tools/check-vendored-lockfile-sync.mjs',
];

function apiError(status) {
  const error = new Error(`HTTP ${status}`);
  error.stderr = Buffer.from(`gh: HTTP ${status}`);
  return error;
}

function harness({ repositoryError, remote = {}, local = {} } = {}) {
  const logs = [];
  const errors = [];
  const execFile = (_command, args) => {
    if (args[1] === `repos/${REPOSITORY}`) {
      if (repositoryError) throw repositoryError;
      return Buffer.from('{}');
    }
    const match = args[1].match(/^repos\/.+\/contents\/(.+)\?ref=(.+)$/);
    assert.ok(match, `Unexpected GitHub request: ${args.join(' ')}`);
    const [, file, encodedRef] = match;
    const ref = decodeURIComponent(encodedRef);
    const result = remote[`${ref}:${file}`] ?? 'same';
    if (result instanceof Error) throw result;
    return Buffer.from(result);
  };
  return {
    logs,
    errors,
    run: () => checkVendoredLockfileSync({
      upstreamRepository: REPOSITORY,
      requestedRef: 'feature',
      execFile,
      readLocalFile: async (file) => Buffer.from(local[file] ?? 'same'),
      log: (message) => logs.push(message),
      error: (message) => errors.push(message),
    }),
  };
}

test('matches every file on the same-named ref', async () => {
  const { run, logs, errors } = harness();
  assert.equal(await run(), true);
  assert.equal(logs.length, FILES.length);
  assert.ok(logs.every((message) => message.endsWith('/feature')));
  assert.deepEqual(errors, []);
});

test('falls back to main when the same-named ref has no files', async () => {
  const remote = Object.fromEntries(FILES.map((file) => [`feature:${file}`, apiError(404)]));
  const { run, logs } = harness({ remote });
  assert.equal(await run(), true);
  assert.equal(logs.length, FILES.length);
  assert.ok(logs.every((message) => message.endsWith('/main')));
});

test('names missing files for each ref', async () => {
  const remote = {
    [`feature:${FILES[0]}`]: apiError(404),
    [`main:${FILES[1]}`]: apiError(404),
  };
  const { run } = harness({ remote });
  await assert.rejects(run, (error) => {
    assert.match(error.message, new RegExp(`feature: ${FILES[0].replaceAll('.', '\\.')}`));
    assert.match(error.message, new RegExp(`main: ${FILES[1].replaceAll('.', '\\.')}`));
    return true;
  });
});

test('says when a ref has none of the files', async () => {
  const remote = Object.fromEntries(
    FILES.flatMap((file) => [
      [`feature:${file}`, apiError(404)],
      [`main:${file}`, apiError(404)],
    ]),
  );
  const { run } = harness({ remote });
  await assert.rejects(
    run,
    /missing by ref: feature: ref not found or has none of the files; main: ref not found or has none of the files$/,
  );
});

test('reports other HTTP failures when reading a file', async () => {
  const { run } = harness({ remote: { [`feature:${FILES[1]}`]: apiError(500) } });
  await assert.rejects(
    run,
    /Failed to read postmill-ai\/postmill-app\/feature\/tools\/lockfile-yaml\.mjs: HTTP 500/,
  );
});

test('reports repository access failure for a 404', async () => {
  const { run } = harness({ repositoryError: apiError(404) });
  await assert.rejects(run, /Cannot access postmill-ai\/postmill-app: HTTP 404.*GH_TOKEN/);
});

test('reports other repository HTTP failures', async () => {
  const { run } = harness({ repositoryError: apiError(500) });
  await assert.rejects(run, /Failed to access postmill-ai\/postmill-app: HTTP 500/);
});

test('returns false and reports a per-file divergence', async () => {
  const { run, logs, errors } = harness({ local: { [FILES[0]]: 'local' } });
  assert.equal(await run(), false);
  assert.equal(logs.length, FILES.length - 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], new RegExp(`^${FILES[0].replaceAll('.', '\\.')} differs from postmill-ai/postmill-app/feature`));
});
