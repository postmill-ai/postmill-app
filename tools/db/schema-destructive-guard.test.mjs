/**
 * Unit tests for schema-destructive-guard.mjs.
 *
 * Run with: node --test tools/db/schema-destructive-guard.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = join(dirname(fileURLToPath(import.meta.url)), 'schema-destructive-guard.mjs');

function runGuard(sql, env = {}) {
  return spawnSync(process.execPath, [guard], {
    input: sql,
    encoding: 'utf8',
    env: { ...process.env, ALLOW_DESTRUCTIVE_SCHEMA: '', ...env },
  });
}

test('allows nullable ADD COLUMN plus DROP NOT NULL in one combined ALTER TABLE', () => {
  // Regression for KAN-349: Prisma folds a PR's nullable columns and another
  // PR's `DROP NOT NULL`s into a single statement. The nullable ADD COLUMNs are
  // safe; the NOT NULL in `DROP NOT NULL` must not be attributed to them.
  const sql = `ALTER TABLE "Post" ADD COLUMN     "clientApprovedAt" TIMESTAMP(3),
ADD COLUMN     "clientApprovedBy" TEXT,
ADD COLUMN     "clientChangeNote" TEXT,
ADD COLUMN     "clientChangesRequestedAt" TIMESTAMP(3),
ADD COLUMN     "clientChangesRequestedBy" TEXT,
ALTER COLUMN "publishDate" DROP NOT NULL,
ALTER COLUMN "integrationId" DROP NOT NULL;`;

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('blocks ADD COLUMN NOT NULL without DEFAULT', () => {
  const result = runGuard('ALTER TABLE "User" ADD COLUMN "required" TEXT NOT NULL;');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
});

test('allows ADD COLUMN NOT NULL with DEFAULT', () => {
  const result = runGuard('ALTER TABLE "User" ADD COLUMN "required" TEXT NOT NULL DEFAULT \'\';');

  assert.equal(result.status, 0, result.stderr);
});

test('does not split clauses on commas inside type parentheses', () => {
  const sql =
    'ALTER TABLE "X" ADD COLUMN "a" VARCHAR(255) NOT NULL, ' +
    'ADD COLUMN "b" DECIMAL(10,2) NOT NULL DEFAULT 0, ' +
    'ADD COLUMN "c" NUMERIC(10, 2);';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  // Only "a" is unsafe: "b" has a DEFAULT and "c" is nullable.
  const findings = result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? [];
  assert.equal(findings.length, 1, result.stderr);
  assert.match(result.stderr, /"a" VARCHAR\(255\) NOT NULL/);
});

test('does not split clauses on commas inside string defaults', () => {
  const sql = 'ALTER TABLE "X" ADD COLUMN "a" TEXT NOT NULL DEFAULT \'one,two\';';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
});

test('blocks ALTER COLUMN SET NOT NULL independently of ADD COLUMN', () => {
  // Regression for KAN-1324: a nullable-to-required change fails at apply time
  // when existing rows contain NULL, even when the same ALTER TABLE also contains
  // a safe nullable ADD COLUMN.
  const sql = 'ALTER TABLE "X" ADD COLUMN "a" TEXT, ALTER COLUMN "b" SET NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ALTER COLUMN SET NOT NULL/);
  assert.match(result.stderr, /"b" SET NOT NULL/);
  assert.doesNotMatch(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
});

test('blocks a standalone ALTER COLUMN SET NOT NULL', () => {
  const result = runGuard('ALTER TABLE "Post" ALTER COLUMN "integrationId" SET NOT NULL;');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ALTER COLUMN SET NOT NULL/);
  assert.match(result.stderr, /"integrationId" SET NOT NULL/);
});

test('reports every ALTER COLUMN SET NOT NULL clause', () => {
  const sql = `ALTER TABLE "X" ALTER COLUMN "a" SET NOT NULL,
ALTER COLUMN "b" SET NOT NULL;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/ALTER COLUMN SET NOT NULL/g) ?? [];
  assert.equal(findings.length, 2, result.stderr);
});

test('allows ALTER COLUMN DROP NOT NULL', () => {
  const result = runGuard('ALTER TABLE "X" ALTER COLUMN "b" DROP NOT NULL;');

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('does not flag NOT NULL in CREATE TABLE', () => {
  const result = runGuard('CREATE TABLE "X" ("id" TEXT NOT NULL);');

  assert.equal(result.status, 0, result.stderr);
});

test('ALLOW_DESTRUCTIVE_SCHEMA=true overrides ALTER COLUMN SET NOT NULL', () => {
  const result = runGuard('ALTER TABLE "X" ALTER COLUMN "b" SET NOT NULL;', {
    ALLOW_DESTRUCTIVE_SCHEMA: 'true',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /overriding/);
});

test('still blocks DROP TABLE, DROP COLUMN and DROP CONSTRAINT', () => {
  const result = runGuard(
    'DROP TABLE "Gone";\n' +
      'ALTER TABLE "X" DROP COLUMN "gone";\n' +
      'ALTER TABLE "X" DROP CONSTRAINT "x_pkey";'
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /DROP TABLE/);
  assert.match(result.stderr, /DROP COLUMN/);
  assert.match(result.stderr, /DROP CONSTRAINT/);
});

test('ALLOW_DESTRUCTIVE_SCHEMA=true overrides findings', () => {
  const result = runGuard('ALTER TABLE "User" ADD COLUMN "required" TEXT NOT NULL;', {
    ALLOW_DESTRUCTIVE_SCHEMA: 'true',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /overriding/);
});

test('empty input exits 2', () => {
  const result = runGuard('');

  assert.equal(result.status, 2);
  assert.match(result.stderr, /empty input/);
});
