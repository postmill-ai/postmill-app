#!/usr/bin/env node
/**
 * migrate-deploy-safe.mjs
 *
 * `prisma migrate deploy`, but safe to run against a database that was created by the
 * pre-ENHANCEMENTS_3 `prisma db push` workflow (i.e. has all the tables but no
 * `_prisma_migrations` history). On such a DB a bare `migrate deploy` aborts with
 * **P3005 "The database schema is not empty"**. This wrapper detects that, baselines the
 * committed `0_init` migration as already-applied (`migrate resolve --applied 0_init`),
 * then re-runs `migrate deploy`.
 *
 * Behaviour:
 *   - Empty DB (CI / boot-guard)           → deploy applies 0_init + later migrations. No baseline.
 *   - Existing db-push DB (local dev/prod)  → P3005 → auto-baseline 0_init → deploy. One-time, idempotent.
 *   - Already-baselined DB                  → deploy is a no-op (or applies new migrations).
 *   - P3005 with `--no-baseline`            → exit 1 before any `migrate resolve`. The container
 *                                             entrypoint passes this: an unattended boot must never
 *                                             guess that an unknown database is a legacy db-push DB.
 *
 * Used by `pnpm run prisma-migrate-deploy-safe` (pm2-run + CI), and by the
 * production container's entrypoint before it starts serving traffic. The raw
 * `prisma-migrate-deploy` script stays available for explicit use.
 *
 * No external deps — shells out to the pinned prisma CLI. Prefers the Prisma
 * binary installed in the workspace (the production image has `node_modules/.bin/prisma`
 * but no pnpm); falls back to `pnpm dlx prisma@6.5.0` in environments without it.
 *
 * ASSUMPTIONS / sharp edges:
 *   - `0_init` is the FIXED baseline: the schema as it stood in June 2026, before the first
 *     timestamped migration (`20260629151301_campaign_metadata`). It is not generated from
 *     the current `schema.prisma` and is never regenerated; the timestamped migrations that
 *     follow it in migrations/ are what bring a database up to the current schema. Never
 *     edit `0_init` — ship a new timestamped migration instead.
 *   - The auto-baseline marks `0_init` as applied WITHOUT verifying the live DB matches it.
 *     Baselining applies only to a pre-migrations database created by `db push` from the
 *     `0_init` baseline schema (all baseline tables, no `_prisma_migrations` history). Do NOT
 *     point this at a DB pushed from an older or otherwise different schema — it would be
 *     marked baselined while missing columns/tables that the later migrations assume. For
 *     a local DB, empty it and re-apply the committed migrations (`prisma migrate reset
 *     --schema <schema>`); for a shared DB, restore a backup instead.
 *   - A P3005 database that cannot be identified as that pre-migrations baseline must not be
 *     baselined; `--no-baseline` turns the ambiguity into a hard failure. `prisma migrate
 *     status` cannot identify it: on such a DB it only suggests `migrate resolve --applied
 *     0_init`.
 *   - Baseline detection keys on Prisma's **P3005** error code (pinned at prisma@6.5.0). If a
 *     future Prisma changes that code/message, the deploy falls through to a hard fail (the
 *     safe direction) rather than baselining blindly — re-pin/adjust the match if you bump prisma.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve from the repository root so the script works from any cwd (the
// container invokes it from /app, but `docker exec` callers may not).
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SCHEMA = join(
  ROOT,
  'libraries/nestjs-libraries/src/database/prisma/schema.prisma'
);
const LOCAL_PRISMA = join(ROOT, 'node_modules/.bin/prisma');
const PRISMA_DLX = ['dlx', 'prisma@6.5.0'];
const BASELINE = '0_init';
const NO_BASELINE = process.argv.includes('--no-baseline');
// Generous cap so a large committed migration set can't trip the default 1 MB stdout buffer.
const MAX_BUFFER = 64 * 1024 * 1024;

function prisma(args, { capture = false } = {}) {
  const [command, commandArgs] = existsSync(LOCAL_PRISMA)
    ? [LOCAL_PRISMA, args]
    : ['pnpm', [...PRISMA_DLX, ...args]];
  return execFileSync(command, [...commandArgs, '--schema', SCHEMA], {
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
}

function deploy() {
  // Capture so we can inspect the failure for P3005 without losing the output.
  return prisma(['migrate', 'deploy'], { capture: true });
}

try {
  const out = deploy();
  process.stdout.write(out);
  console.log('migrate-deploy-safe: migrations applied.');
} catch (err) {
  const text = `${err.stdout || ''}${err.stderr || ''}`;
  process.stdout.write(text);

  const needsBaseline =
    text.includes('P3005') ||
    /database schema is not empty/i.test(text);

  if (!needsBaseline) {
    console.error('migrate-deploy-safe: deploy failed (not a baseline case).');
    process.exit(1);
  }

  if (NO_BASELINE) {
    console.error(
      'migrate-deploy-safe: P3005 — the database schema is not empty but has no ' +
        'migration history. Refusing to baseline automatically (--no-baseline). ' +
        'Check that DATABASE_URL points at Postmill\'s database; if it does, run ' +
        '`prisma migrate status` and open an issue with the output before changing anything.'
    );
    process.exit(1);
  }

  console.error(
    `migrate-deploy-safe: P3005 — existing db-push database detected. ` +
      `Baselining "${BASELINE}" as already-applied, then re-deploying.`
  );
  try {
    prisma(['migrate', 'resolve', '--applied', BASELINE]);
    const out = deploy();
    process.stdout.write(out);
    console.log('migrate-deploy-safe: baselined and migrations applied.');
  } catch (retryErr) {
    process.stdout.write(`${retryErr.stdout || ''}${retryErr.stderr || ''}`);
    console.error('migrate-deploy-safe: baseline + re-deploy failed.');
    process.exit(1);
  }
}
