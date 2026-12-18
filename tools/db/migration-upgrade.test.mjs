/**
 * Regression test for KAN-2351: releasing a new image must apply new
 * migrations on top of an already-migrated database without replaying an
 * applied migration under a renamed directory.
 *
 * Run with:
 *   TEST_DATABASE_ADMIN_URL=postgresql://postmill-local:postmill-local-pwd@localhost:5432/postgres \
 *     node --test tools/db/migration-upgrade.test.mjs
 *
 * The integration case needs TEST_DATABASE_ADMIN_URL pointing at a database
 * whose user may CREATE/DROP databases. It is skipped when that is unset.
 * MIGRATION_UPGRADE_BASE_REF selects the base revision whose migrations are
 * applied first (default: release/v1.7.0).
 */

import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(here));
const prismaBin = join(repoRoot, 'node_modules/.bin/prisma');
const prismaDir = join(repoRoot, 'libraries/nestjs-libraries/src/database/prisma');
const schemaPath = join(prismaDir, 'schema.prisma');
const migrationsPath = join(prismaDir, 'migrations');
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const requestedBaseRef = process.env.MIGRATION_UPGRADE_BASE_REF ?? 'release/v1.7.0';
const MAX_BUFFER = 64 * 1024 * 1024;

function migrationNames(migrationsDirectory) {
  return readdirSync(migrationsDirectory)
    .filter((entry) => statSync(join(migrationsDirectory, entry)).isDirectory())
    .sort();
}

function resolveBaseCommit() {
  const candidates = [requestedBaseRef, `origin/${requestedBaseRef}`];
  for (const ref of [...new Set(candidates)]) {
    const rev = spawnSync(
      'git',
      ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      { encoding: 'utf8' }
    );
    if (rev.status === 0) return rev.stdout.trim();
  }
  return null;
}

function runPrisma(schema, args, env) {
  return spawnSync(prismaBin, [...args, '--schema', schema], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
    maxBuffer: MAX_BUFFER,
    timeout: 600_000,
  });
}

test(
  'head migrations apply cleanly on top of base migrations',
  { skip: adminUrl ? false : 'set TEST_DATABASE_ADMIN_URL to run the database upgrade test' },
  async () => {
    const baseCommit = resolveBaseCommit();
    assert.ok(
      baseCommit,
      `could not resolve base migration revision "${requestedBaseRef}" (set MIGRATION_UPGRADE_BASE_REF)`
    );

    const pg = await import('pg');
    const Client = pg.Client ?? pg.default.Client;
    const dbName = `postmill_upgrade_test_${process.pid}_${Date.now()}`;
    const admin = new Client({ connectionString: adminUrl });
    const work = mkdtempSync(join(tmpdir(), 'postmill-migration-upgrade-'));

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
        PRISMA_HIDE_UPDATE_MESSAGE: '1',
      };

      const tempSchema = join(work, 'prisma', 'schema.prisma');
      mkdirSync(dirname(tempSchema), { recursive: true });
      cpSync(schemaPath, tempSchema);

      const archive = spawnSync(
        'git',
        [
          '-C',
          repoRoot,
          'archive',
          '--format=tar',
          baseCommit,
          'libraries/nestjs-libraries/src/database/prisma/migrations',
        ],
        { maxBuffer: MAX_BUFFER }
      );
      assert.equal(
        archive.status,
        0,
        `git archive failed: ${archive.stderr?.toString() ?? ''}`
      );
      const extract = spawnSync('tar', ['-xf', '-', '-C', work], {
        input: archive.stdout,
        maxBuffer: MAX_BUFFER,
      });
      assert.equal(
        extract.status,
        0,
        `tar extract failed: ${extract.stderr?.toString() ?? ''}`
      );

      const baseMigrationsPath = join(
        work,
        'libraries/nestjs-libraries/src/database/prisma/migrations'
      );
      const baseMigrationNames = migrationNames(baseMigrationsPath);
      cpSync(baseMigrationsPath, join(work, 'prisma', 'migrations'), { recursive: true });

      const baseDeploy = runPrisma(tempSchema, ['migrate', 'deploy'], env);
      const baseOutput = `${baseDeploy.stdout ?? ''}\n${baseDeploy.stderr ?? ''}`;
      assert.equal(baseDeploy.status, 0, `base migration deploy failed:\n${baseOutput}`);

      rmSync(join(work, 'prisma', 'migrations'), { recursive: true, force: true });
      cpSync(migrationsPath, join(work, 'prisma', 'migrations'), { recursive: true });
      const headMigrationNames = migrationNames(migrationsPath);

      const headDeploy = runPrisma(tempSchema, ['migrate', 'deploy'], env);
      const headOutput = `${headDeploy.stdout ?? ''}\n${headDeploy.stderr ?? ''}`;
      assert.equal(
        headDeploy.status,
        0,
        `head migration deploy failed on a database already at the base revision:\n${headOutput}`
      );

      const client = new Client({ connectionString: targetUrl.toString() });
      await client.connect();
      try {
        const rows = await client.query(
          `SELECT migration_name, finished_at, rolled_back_at
             FROM _prisma_migrations`
        );
        const failed = rows.rows.filter(
          (row) => !row.finished_at || row.rolled_back_at
        );
        assert.deepEqual(failed, [], 'upgrade must not leave failed migration rows');

        const applied = new Set(
          rows.rows
            .filter((row) => row.finished_at && !row.rolled_back_at)
            .map((row) => row.migration_name)
        );
        for (const name of baseMigrationNames) {
          assert.ok(
            applied.has(name),
            `base migration identity was lost or applied under a new name: ${name}`
          );
        }
        for (const name of headMigrationNames) {
          assert.ok(applied.has(name), `head migration was not applied: ${name}`);
        }
      } finally {
        await client.end();
      }

      const diff = spawnSync(
        prismaBin,
        [
          'migrate',
          'diff',
          '--from-url',
          targetUrl.toString(),
          '--to-schema-datamodel',
          schemaPath,
          '--exit-code',
        ],
        { cwd: repoRoot, encoding: 'utf8', env, maxBuffer: MAX_BUFFER, timeout: 600_000 }
      );
      assert.equal(
        diff.status,
        0,
        `upgraded database diverges from schema.prisma:\n${diff.stdout ?? ''}\n${diff.stderr ?? ''}`
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
      await admin
        .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
        .catch(async () => {
          await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
        });
      await admin.end();
    }
  }
);
