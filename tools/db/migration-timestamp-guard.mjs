#!/usr/bin/env node
/**
 * migration-timestamp-guard.mjs
 *
 * Fails when two committed Prisma migration directories share the same
 * 14-digit timestamp prefix (`YYYYMMDDHHMMSS`). Prisma orders migrations by the
 * full directory name, but duplicate prefixes make the intended apply order
 * ambiguous and have repeatedly caused release-time collisions.
 *
 * The two intentional release/v1.7.0 name pairs restored by KAN-2351 are the
 * only allowed duplicates; those migrations already ran on databases and must
 * keep their applied names. The exact four names are pinned — any other pair
 * under an allowlisted timestamp is rejected:
 *   - 20261208120001_add_design_user_named
 *   - 20261208120001_file_org_last_used_concurrent_idx
 *   - 20261208120002_design_folderId_concurrent_idx
 *   - 20261208120002_file_org_usage_count_concurrent_idx
 *
 * With --base-dir or --base-ref, also rejects any migration that is not in the
 * base set and sorts before the latest base migration (a new migration must
 * sort after every existing one so Prisma applies it last).
 *
 * Usage:
 *   node tools/db/migration-timestamp-guard.mjs
 *   node tools/db/migration-timestamp-guard.mjs --dir path/to/migrations
 *   node tools/db/migration-timestamp-guard.mjs --base-ref origin/main
 *
 * Exit codes:
 *   0  every migration timestamp is unique (or an intentional allowed pair)
 *      and, when a base is given, every new migration sorts after the base
 *   1  duplicate timestamp prefix(es) or out-of-order new migration(s) found
 *   2  invalid arguments or unreadable migrations directory
 *
 * No external dependencies (Node built-ins only).
 */

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_SUBDIR = 'libraries/nestjs-libraries/src/database/prisma/migrations';
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');
const DEFAULT_DIR = resolve(REPO_ROOT, MIGRATIONS_SUBDIR);

const ALLOWED_DUPLICATE_NAMES = new Map([
  [
    '20261208120001',
    new Set([
      '20261208120001_add_design_user_named',
      '20261208120001_file_org_last_used_concurrent_idx',
    ]),
  ],
  [
    '20261208120002',
    new Set([
      '20261208120002_design_folderId_concurrent_idx',
      '20261208120002_file_org_usage_count_concurrent_idx',
    ]),
  ],
]);

function parseArgs(args) {
  let dir = DEFAULT_DIR;
  let baseDir = null;
  let baseRef = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--base-dir' || arg === '--base-ref') {
      const value = args[i + 1];
      if (!value) {
        console.error(`migration-timestamp-guard: ${arg} requires an argument`);
        process.exit(2);
      }
      if (arg === '--dir') dir = resolve(value);
      if (arg === '--base-dir') baseDir = resolve(value);
      if (arg === '--base-ref') baseRef = value;
      i += 1;
    } else {
      console.error(`migration-timestamp-guard: unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { dir, baseDir, baseRef };
}

function readMigrationNames(directory) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    console.error(
      `migration-timestamp-guard: cannot read migrations directory ${directory}: ${error.message}`
    );
    process.exit(2);
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

function readBaseRefMigrationNames(baseRef) {
  const result = spawnSync(
    'git',
    ['-C', REPO_ROOT, 'ls-tree', '--name-only', `${baseRef}:${MIGRATIONS_SUBDIR}`],
    { encoding: 'utf8' }
  );
  if (result.status !== 0) {
    console.error(
      `migration-timestamp-guard: cannot list migrations at base ref "${baseRef}": ${
        result.stderr?.trim() || result.error?.message || 'git ls-tree failed'
      }`
    );
    process.exit(2);
  }
  return result.stdout
    .split(/\r?\n/)
    .map((line) => basename(line.trim()))
    .filter(Boolean);
}

const { dir, baseDir, baseRef } = parseArgs(process.argv.slice(2));

const entryNames = readMigrationNames(dir);

const byTimestamp = new Map();
const timestampedNames = [];
let migrationCount = 0;

for (const name of entryNames) {
  const match = /^(\d{14})_/.exec(name);
  if (!match) continue;

  migrationCount += 1;
  timestampedNames.push(name);
  const timestamp = match[1];
  const group = byTimestamp.get(timestamp) ?? [];
  group.push(name);
  byTimestamp.set(timestamp, group);
}

function isAllowedDuplicate(timestamp, names) {
  const allowed = ALLOWED_DUPLICATE_NAMES.get(timestamp);
  if (!allowed) return false;
  return names.length === allowed.size && names.every((name) => allowed.has(name));
}

const violations = [...byTimestamp.entries()]
  .filter(
    ([timestamp, names]) => names.length > 1 && !isAllowedDuplicate(timestamp, names)
  )
  .sort(([a], [b]) => a.localeCompare(b));

if (violations.length > 0) {
  console.error('migration-timestamp-guard: duplicate migration timestamp prefix(es) found:');
  for (const [timestamp, names] of violations) {
    console.error(`  ${timestamp}:`);
    for (const name of names.sort()) {
      console.error(`    ${name}`);
    }
  }
  console.error(
    'Rename one directory to a unique timestamp later than every existing migration (leave migration.sql unchanged).'
  );
  process.exit(1);
}

if (baseDir || baseRef) {
  const baseNames = baseDir
    ? readMigrationNames(baseDir)
    : readBaseRefMigrationNames(baseRef);
  const baseTimestampedNames = baseNames
    .filter((name) => /^\d{14}_/.test(name))
    .sort();
  const baseSet = new Set(baseNames);
  if (baseTimestampedNames.length > 0) {
    const latestBaseName = baseTimestampedNames[baseTimestampedNames.length - 1];
    const outOfOrder = timestampedNames
      .filter((name) => !baseSet.has(name) && name < latestBaseName)
      .sort();
    if (outOfOrder.length > 0) {
      console.error(
        'migration-timestamp-guard: new migration(s) do not sort after existing migrations:'
      );
      console.error(`  latest base migration: ${latestBaseName}`);
      for (const name of outOfOrder) {
        console.error(`  ${name}`);
      }
      console.error(
        'Rename the new directory to a timestamp later than every existing migration (leave migration.sql unchanged).'
      );
      process.exit(1);
    }
  }
}

console.log(
  `migration-timestamp-guard: ${migrationCount} timestamped migrations checked; no disallowed duplicate timestamps.`
);
