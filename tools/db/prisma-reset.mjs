#!/usr/bin/env node
/**
 * prisma-reset.mjs — `prisma migrate reset --force`, for a local database only (KAN-1573).
 *
 * Prisma reads DATABASE_URL from the environment, then from the repo-root `.env`. This wrapper
 * resolves it the same way and refuses unless the host is loopback, so a checkout whose `.env`
 * points at a shared or production database (a server checkout, a Compose service host) can't be
 * wiped by accident. To reset a non-loopback throwaway database on purpose, set
 * PRISMA_RESET_ALLOW_HOST to that exact host.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SCHEMA = './libraries/nestjs-libraries/src/database/prisma/schema.prisma';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Returns why the reset must not run, or null when the target is a local database. */
export function resetRefusal(env, dotenv = {}) {
  if ((env.NODE_ENV ?? dotenv.NODE_ENV) === 'production') return 'NODE_ENV is production';
  const raw = env.DATABASE_URL ?? dotenv.DATABASE_URL;
  if (!raw) return 'DATABASE_URL is not set';
  let host;
  try {
    host = new URL(raw).hostname;
  } catch {
    return 'DATABASE_URL is not a valid URL';
  }
  if (LOOPBACK.has(host) || (env.PRISMA_RESET_ALLOW_HOST && host === env.PRISMA_RESET_ALLOW_HOST)) {
    return null;
  }
  return `DATABASE_URL points at "${host}", not a loopback host`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envFile = join(repoRoot, '.env');
  const dotenv = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
  const refusal = resetRefusal(process.env, dotenv);
  if (refusal) {
    console.error(
      `prisma-reset: refusing to drop the database: ${refusal}. ` +
        'It only resets a local database; set PRISMA_RESET_ALLOW_HOST=<host> to reset another throwaway database.'
    );
    process.exit(1);
  }
  const result = spawnSync(
    'pnpm',
    ['dlx', 'prisma@6.5.0', 'migrate', 'reset', '--force', '--schema', SCHEMA],
    { cwd: repoRoot, stdio: 'inherit' }
  );
  process.exit(result.status ?? 1);
}
