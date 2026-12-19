/**
 * Unit tests for migration-timestamp-guard.mjs.
 *
 * Run with: node --test tools/db/migration-timestamp-guard.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = join(dirname(fileURLToPath(import.meta.url)), 'migration-timestamp-guard.mjs');

function makeMigrations(entries) {
  const root = mkdtempSync(join(tmpdir(), 'postmill-migration-timestamp-'));
  for (const entry of entries) {
    if (entry.endsWith('.toml')) {
      writeFileSync(join(root, entry), '');
    } else {
      mkdirSync(join(root, entry), { recursive: true });
      writeFileSync(join(root, entry, 'migration.sql'), 'SELECT 1;');
    }
  }
  return root;
}

function runGuard(dir, extraArgs = []) {
  const args = [guard, ...(dir ? ['--dir', dir] : []), ...extraArgs];
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

test('passes when every migration timestamp is unique and ignores non-migration entries', () => {
  const root = makeMigrations([
    '0_init',
    'migration_lock.toml',
    '20261217140000_file_purge_claimed_at',
    '20261217140100_add_digest_delivery_claim_lease',
    '20261217140200_social_comment_platform_comment_id_idx',
  ]);
  try {
    const result = runGuard(root);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /3 timestamped migrations checked/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails when two migration directories share the same 14-digit timestamp prefix', () => {
  const root = makeMigrations([
    '20261217140000_file_purge_claimed_at',
    '20261217140000_social_comment_platform_comment_id_idx',
  ]);
  try {
    const result = runGuard(root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /duplicate migration timestamp prefix/);
    assert.match(result.stderr, /20261217140000/);
    assert.match(result.stderr, /20261217140000_file_purge_claimed_at/);
    assert.match(result.stderr, /20261217140000_social_comment_platform_comment_id_idx/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('allows only the two intentional release/v1.7.0 timestamp pairs', () => {
  const root = makeMigrations([
    '20261208120001_add_design_user_named',
    '20261208120001_file_org_last_used_concurrent_idx',
    '20261208120002_design_folderId_concurrent_idx',
    '20261208120002_file_org_usage_count_concurrent_idx',
  ]);
  try {
    const result = runGuard(root);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no disallowed duplicate timestamps/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('still fails on a non-allowlisted duplicate alongside the intentional pairs', () => {
  const root = makeMigrations([
    '20261208120001_add_design_user_named',
    '20261208120001_file_org_last_used_concurrent_idx',
    '20261208120002_design_folderId_concurrent_idx',
    '20261208120002_file_org_usage_count_concurrent_idx',
    '20261217140000_file_purge_claimed_at',
    '20261217140000_social_comment_platform_comment_id_idx',
  ]);
  try {
    const result = runGuard(root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /20261217140000/);
    assert.doesNotMatch(result.stderr, /20261208120001|20261208120002/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails when an allowlisted timestamp has more than its intentional pair', () => {
  const root = makeMigrations([
    '20261208120001_add_design_user_named',
    '20261208120001_file_org_last_used_concurrent_idx',
    '20261208120001_extra_migration',
  ]);
  try {
    const result = runGuard(root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /20261208120001/);
    assert.match(result.stderr, /20261208120001_extra_migration/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pins the four allowlisted names instead of allowing any pair', () => {
  const root = makeMigrations([
    '20261208120001_add_design_user_named',
    '20261208120001_renamed_extra_migration',
  ]);
  try {
    const result = runGuard(root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /duplicate migration timestamp prefix/);
    assert.match(result.stderr, /20261208120001_renamed_extra_migration/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pins the allowlisted names across their expected pairings', () => {
  const root = makeMigrations([
    '20261208120001_add_design_user_named',
    '20261208120001_file_org_usage_count_concurrent_idx',
  ]);
  try {
    const result = runGuard(root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /20261208120001/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('passes when a new migration sorts after the latest base migration', () => {
  const base = makeMigrations([
    '20261218000000_existing_last',
    '20261217000000_existing_earlier',
  ]);
  const current = makeMigrations([
    '20261217000000_existing_earlier',
    '20261218000000_existing_last',
    '20261219000000_new_migration',
  ]);
  try {
    const result = runGuard(current, ['--base-dir', base]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no disallowed duplicate timestamps/);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(current, { recursive: true, force: true });
  }
});

test('fails when a new migration sorts before the latest base migration', () => {
  const base = makeMigrations([
    '20261218000000_existing_last',
    '20261217000000_existing_earlier',
  ]);
  const current = makeMigrations([
    '20261217000000_existing_earlier',
    '20261217595959_new_too_early',
    '20261218000000_existing_last',
  ]);
  try {
    const result = runGuard(current, ['--base-dir', base]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /new migration\(s\) do not sort after existing migrations/);
    assert.match(result.stderr, /latest base migration: 20261218000000_existing_last/);
    assert.match(result.stderr, /20261217595959_new_too_early/);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(current, { recursive: true, force: true });
  }
});

test('committed migrations satisfy the unique-timestamp guard', () => {
  const result = runGuard();

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /no disallowed duplicate timestamps/);
});
