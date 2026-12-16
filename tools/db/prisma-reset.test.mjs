/**
 * Regression tests for KAN-1573: `pnpm run prisma-reset` must rebuild the
 * database through the committed migrations. A following
 * `pnpm run prisma-migrate-deploy-safe` must then be a no-op with no failed
 * `_prisma_migrations` rows (the old `db push --force-reset` left no history,
 * so the deploy baselined `0_init` and then failed on the first timestamped
 * migration).
 *
 * Run with:
 *   node --test tools/db/prisma-reset.test.mjs
 *
 * The integration case needs TEST_DATABASE_ADMIN_URL pointing at a database
 * whose user may CREATE/DROP databases. It is skipped when that is unset.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resetRefusal } from './prisma-reset.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(here));
const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const resetScript = packageJson.scripts?.['prisma-reset'] ?? '';
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;

function runPnpm(script, env) {
  return spawnSync('pnpm', ['run', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 600_000,
  });
}

test('prisma-reset replays committed migrations instead of db push', () => {
  assert.equal(resetScript, 'node tools/db/prisma-reset.mjs');
  const wrapper = readFileSync(join(here, 'prisma-reset.mjs'), 'utf8');
  assert.match(wrapper, /'migrate', 'reset', '--force', '--schema', SCHEMA/);
  assert.doesNotMatch(wrapper, /\bdb push\b/);
});

test('prisma-reset only resets a loopback database', () => {
  const local = 'postgresql://u:p@localhost:5432/db';
  assert.equal(resetRefusal({ DATABASE_URL: local }), null);
  assert.equal(resetRefusal({ DATABASE_URL: 'postgresql://u:p@127.0.0.1/db' }), null);
  assert.equal(resetRefusal({ DATABASE_URL: 'postgresql://u:p@[::1]:5432/db' }), null);
  assert.equal(resetRefusal({}, { DATABASE_URL: local }), null);
  assert.match(
    resetRefusal({ DATABASE_URL: 'postgresql://u:p@postmill-postgres:5432/db' }),
    /postmill-postgres/
  );
  assert.match(resetRefusal({ DATABASE_URL: 'postgresql://u:p@db.example.com/db' }), /loopback/);
  assert.match(
    resetRefusal({}, { DATABASE_URL: 'postgresql://u:p@db.example.com/db' }),
    /loopback/
  );
  assert.match(
    resetRefusal({ DATABASE_URL: 'postgresql://u:p@db.example.com/db' }, { DATABASE_URL: local }),
    /loopback/,
    'the process environment wins over .env, as it does for Prisma'
  );
  assert.match(resetRefusal({ DATABASE_URL: local, NODE_ENV: 'production' }), /production/);
  assert.match(resetRefusal({ DATABASE_URL: local }, { NODE_ENV: 'production' }), /production/);
  assert.match(resetRefusal({}), /not set/);
  assert.equal(
    resetRefusal({
      DATABASE_URL: 'postgresql://u:p@scratch-db:5432/db',
      PRISMA_RESET_ALLOW_HOST: 'scratch-db',
    }),
    null
  );
});

test('prisma-reset exits before running prisma for a remote database', () => {
  const run = spawnSync(process.execPath, [join(here, 'prisma-reset.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgresql://u:p@db.example.com:5432/prod' },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /refusing to drop the database/);
  assert.doesNotMatch(run.stdout, /Prisma schema loaded/);
});

test(
  'prisma-reset leaves a deploy-safe migration history',
  { skip: adminUrl ? false : 'set TEST_DATABASE_ADMIN_URL to run the database regression test' },
  async () => {
    const pg = await import('pg');
    const Client = pg.Client ?? pg.default.Client;
    const dbName = `postmill_reset_test_${process.pid}_${Date.now()}`;
    const admin = new Client({ connectionString: adminUrl });

    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${dbName}"`);

      const targetUrl = new URL(adminUrl);
      targetUrl.pathname = `/${dbName}`;
      targetUrl.search = '';
      targetUrl.hash = '';
      const env = {
        ...process.env,
        DATABASE_URL: targetUrl.toString(),
      };

      const reset = runPnpm('prisma-reset', env);
      assert.equal(
        reset.status,
        0,
        `prisma-reset failed:\n${reset.stdout ?? ''}\n${reset.stderr ?? ''}`
      );

      const deploy = runPnpm('prisma-migrate-deploy-safe', env);
      const deployOutput = `${deploy.stdout ?? ''}\n${deploy.stderr ?? ''}`;
      assert.equal(deploy.status, 0, `migrate-deploy-safe failed:\n${deployOutput}`);
      assert.match(deployOutput, /No pending migrations to apply\./);
      assert.doesNotMatch(
        deployOutput,
        /Baselining/,
        'a reset database must already have a complete migration history'
      );

      const client = new Client({ connectionString: targetUrl.toString() });
      await client.connect();
      try {
        const failed = await client.query(
          `SELECT migration_name, finished_at, rolled_back_at
             FROM _prisma_migrations
            WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL`
        );
        assert.deepEqual(failed.rows, [], 'reset must not leave failed migration rows');

        const applied = await client.query(
          `SELECT count(*)::int AS count
             FROM _prisma_migrations
            WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`
        );
        assert.ok(
          applied.rows[0].count > 1,
          'reset must record the full committed migration history'
        );
      } finally {
        await client.end();
      }
    } finally {
      await admin
        .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
        .catch(async () => {
          await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
        });
      await admin.end();
    }
  }
);
