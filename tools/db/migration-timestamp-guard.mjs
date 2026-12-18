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
 * keep their applied names:
 *   - 20261208120001_add_design_user_named
 *   - 20261208120001_file_org_last_used_concurrent_idx
 *   - 20261208120002_design_folderId_concurrent_idx
 *   - 20261208120002_file_org_usage_count_concurrent_idx
 *
 * Usage:
 *   node tools/db/migration-timestamp-guard.mjs
 *   node tools/db/migration-timestamp-guard.mjs --dir path/to/migrations
 *
 * Exit codes:
 *   0  every migration timestamp is unique (or an intentional allowed pair)
 *   1  duplicate timestamp prefix(es) found
 *   2  invalid arguments or unreadable migrations directory
 *
 * No external dependencies (Node built-ins only).
 */

import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../libraries/nestjs-libraries/src/database/prisma/migrations'
);

const ALLOWED_DUPLICATE_TIMESTAMPS = new Set(['20261208120001', '20261208120002']);

function parseArgs(args) {
  let dir = DEFAULT_DIR;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dir') {
      const value = args[i + 1];
      if (!value) {
        console.error('migration-timestamp-guard: --dir requires a path argument');
        process.exit(2);
      }
      dir = resolve(value);
      i += 1;
    } else {
      console.error(`migration-timestamp-guard: unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return dir;
}

const dir = parseArgs(process.argv.slice(2));

let entries;
try {
  entries = readdirSync(dir, { withFileTypes: true });
} catch (error) {
  console.error(
    `migration-timestamp-guard: cannot read migrations directory ${dir}: ${error.message}`
  );
  process.exit(2);
}

const byTimestamp = new Map();
let migrationCount = 0;

for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const match = /^(\d{14})_/.exec(entry.name);
  if (!match) continue;

  migrationCount += 1;
  const timestamp = match[1];
  const group = byTimestamp.get(timestamp) ?? [];
  group.push(entry.name);
  byTimestamp.set(timestamp, group);
}

const violations = [...byTimestamp.entries()]
  .filter(([timestamp, names]) => {
    const isAllowedPair =
      ALLOWED_DUPLICATE_TIMESTAMPS.has(timestamp) && names.length === 2;
    return names.length > 1 && !isAllowedPair;
  })
  .sort(([a], [b]) => a.localeCompare(b));

if (violations.length === 0) {
  console.log(
    `migration-timestamp-guard: ${migrationCount} timestamped migrations checked; no disallowed duplicate timestamps.`
  );
  process.exit(0);
}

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
