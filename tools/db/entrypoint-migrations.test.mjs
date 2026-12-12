/**
 * Regression tests for KAN-1070: the production image must apply committed
 * migrations before it starts serving traffic, and the migration helper must
 * work in the runtime image (which has no pnpm).
 *
 * Run with: node --test tools/db/entrypoint-migrations.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(here));
const entrypoint = readFileSync(join(repoRoot, 'docker/entrypoint.sh'), 'utf8');
const migrator = readFileSync(join(here, 'migrate-deploy-safe.mjs'), 'utf8');

test('entrypoint applies migrations before starting the app processes', () => {
  const migration = entrypoint.indexOf(
    'node /app/tools/db/migrate-deploy-safe.mjs --no-baseline'
  );
  const backend = entrypoint.indexOf('/app/apps/backend/dist/apps/backend/src/main.js');
  const frontend = entrypoint.indexOf('/app/node_modules/.bin/next start');
  const nginx = entrypoint.indexOf('nginx -c /app/docker/nginx.prod.conf');

  assert.notEqual(migration, -1, 'entrypoint must invoke migrate-deploy-safe.mjs');
  for (const [name, position] of [
    ['backend', backend],
    ['frontend', frontend],
    ['nginx', nginx],
  ]) {
    assert.notEqual(position, -1, `entrypoint must still start ${name}`);
    assert.ok(
      migration < position,
      `migrations must run before ${name} starts serving traffic`
    );
  }

  assert.match(
    entrypoint,
    /if ! node \/app\/tools\/db\/migrate-deploy-safe\.mjs --no-baseline; then[\s\S]*?exit 1/,
    'a failed migration must exit instead of starting the app'
  );
});

test('migrator prefers the workspace Prisma binary over pnpm dlx', () => {
  const root = mkdtempSync(join(tmpdir(), 'postmill-migrate-safe-'));
  try {
    mkdirSync(join(root, 'tools/db'), { recursive: true });
    writeFileSync(join(root, 'tools/db/migrate-deploy-safe.mjs'), migrator);

    const prisma = join(root, 'node_modules/.bin/prisma');
    const invocation = join(root, 'invocation');
    mkdirSync(dirname(prisma), { recursive: true });
    writeFileSync(
      prisma,
      `#!/bin/sh\nprintf '%s\\n' "$*" > '${invocation}'\nexit 0\n`,
      { mode: 0o755 }
    );

    const result = spawnSync(
      process.execPath,
      [join(root, 'tools/db/migrate-deploy-safe.mjs')],
      { encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'unused' } }
    );

    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(invocation, 'utf8').trim();
    assert.match(args, /^migrate deploy --schema /);
    assert.match(
      args,
      /libraries\/nestjs-libraries\/src\/database\/prisma\/schema\.prisma$/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--no-baseline refuses to baseline an unknown P3005 database', () => {
  const root = mkdtempSync(join(tmpdir(), 'postmill-migrate-nobaseline-'));
  try {
    mkdirSync(join(root, 'tools/db'), { recursive: true });
    writeFileSync(join(root, 'tools/db/migrate-deploy-safe.mjs'), migrator);

    const prisma = join(root, 'node_modules/.bin/prisma');
    const invocation = join(root, 'invocation');
    mkdirSync(dirname(prisma), { recursive: true });
    writeFileSync(
      prisma,
      `#!/bin/sh\n` +
        `printf '%s\\n' "$*" >> '${invocation}'\n` +
        `case "$*" in\n` +
        `  *'migrate deploy'*) echo 'P3005 The database schema is not empty' >&2; exit 1;;\n` +
        `esac\n` +
        `exit 0\n`,
      { mode: 0o755 }
    );

    const result = spawnSync(
      process.execPath,
      [join(root, 'tools/db/migrate-deploy-safe.mjs'), '--no-baseline'],
      { encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'unused' } }
    );

    assert.equal(result.status, 1);
    const calls = readFileSync(invocation, 'utf8').trim().split('\n');
    assert.equal(calls.length, 1, 'must call prisma exactly once');
    assert.match(calls[0], /^migrate deploy --schema /);
    assert.doesNotMatch(calls.join('\n'), /migrate resolve/);
    assert.match(result.stderr, /P3005/);
    assert.match(result.stderr, /--no-baseline/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
