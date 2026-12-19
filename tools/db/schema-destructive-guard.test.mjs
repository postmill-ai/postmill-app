/**
 * Unit tests for schema-destructive-guard.mjs.
 *
 * Run with: node --test tools/db/schema-destructive-guard.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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

test('blocks ADD COLUMN NOT NULL when the added column itself is named "default"', () => {
  // Prisma emits this for a required field named `default`. The quoted
  // identifier must not be mistaken for the DEFAULT keyword.
  const result = runGuard('ALTER TABLE "A" ADD COLUMN "default" BOOLEAN NOT NULL;');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
  assert.match(result.stderr, /"default" BOOLEAN NOT NULL/);
});

test('ignores DEFAULT text inside a string literal or CHECK constraint', () => {
  const sql = `ALTER TABLE "A" ADD COLUMN "b" TEXT NOT NULL CHECK ("b" <> 'default');`;

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
});

test('ignores DEFAULT text inside line and block comments', () => {
  const sql =
    'ALTER TABLE "A" ADD COLUMN "b" TEXT NOT NULL -- no DEFAULT here\n' +
    ';\n' +
    'ALTER TABLE "C" ADD COLUMN "d" TEXT NOT NULL /* DEFAULT */;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? [];
  assert.equal(findings.length, 2, result.stderr);
});

test('an E-string escape does not hide a later NOT NULL column', () => {
  // Regression for the splitTopLevel quote state: the backslash-escaped quote
  // used to leave the parser inside a string, swallowing the second clause.
  const sql = `ALTER TABLE "X" ADD COLUMN "a" TEXT DEFAULT E'it\\'s', ADD COLUMN "b" TEXT NOT NULL;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? [];
  assert.equal(findings.length, 1, result.stderr);
  assert.match(result.stderr, /"b" TEXT NOT NULL/);
});

test('a dollar-quoted body does not hide a later NOT NULL column', () => {
  const sql =
    `ALTER TABLE "X" ADD COLUMN "a" TEXT DEFAULT $$it's$$, ADD COLUMN "b" TEXT NOT NULL;\n` +
    `ALTER TABLE "Y" ADD COLUMN "c" TEXT DEFAULT $tag$it's$tag$;\n` +
    'ALTER TABLE "Z" ADD COLUMN "d" TEXT NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? [];
  assert.equal(findings.length, 2, result.stderr);
  assert.match(result.stderr, /"b" TEXT NOT NULL/);
  assert.match(result.stderr, /"d" TEXT NOT NULL/);
});

test('a non-ASCII dollar-quote tag does not hide later destructive statements', () => {
  // Regression for KAN-1658: the tag pattern and identifier-boundary test were
  // ASCII-only, so `$café$…$café$` was not recognised as one literal and a quote
  // inside the body opened a string that hid every later statement.
  const sql =
    `COMMENT ON TABLE "X" IS $café$it's$café$;\n` +
    'DROP TABLE "Gone";\n' +
    `DO $école$ BEGIN\n  RAISE NOTICE 'it''s fine';\n  DROP TABLE "AlsoGone";\nEND $école$;\n` +
    'ALTER TABLE "X" ADD COLUMN "safe" TEXT;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 5\)/);
});

test('a non-ASCII dollar-quote tag does not hide a later unsafe clause', () => {
  const sql = `ALTER TABLE "X" ADD COLUMN "a" TEXT DEFAULT $café$it's$café$, ADD COLUMN "b" TEXT NOT NULL;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
  assert.match(result.stderr, /"b" TEXT NOT NULL/);
});

test('a non-ASCII dollar-quote tag keeps non-executed body text data', () => {
  const sql =
    `COMMENT ON TABLE "X" IS $café$it's fine$café$;\n` +
    `DO $école$ BEGIN RAISE NOTICE 'drop shadow'; END $école$;\n` +
    'ALTER TABLE "X" ADD COLUMN "safe" TEXT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

// A tag is scanned byte by byte, so PostgreSQL accepts symbols, emoji,
// combining marks and non-ASCII digits, not just letters and numbers. Each of
// these tags used to fail the tag pattern, leaving the `'` in the body to open a
// string that hid every later statement.
const NON_ASCII_TAGS = [
  ['symbol', '$©$'],
  ['emoji', '$😀$'],
  ['combining mark', '$e\u0301$'],
  ['non-ASCII digit', '$٣$'],
];

test('every non-ASCII dollar-quote tag form does not hide a later DROP', () => {
  for (const [kind, tag] of NON_ASCII_TAGS) {
    const sql = `COMMENT ON TABLE "X" IS ${tag}it's${tag};\nDROP TABLE "Gone";`;

    const result = runGuard(sql);

    assert.equal(result.status, 1, `${kind} tag: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/, `${kind} tag`);
  }
});

test('every non-ASCII dollar-quote tag form does not hide a later unsafe clause', () => {
  for (const [kind, tag] of NON_ASCII_TAGS) {
    const sql = `ALTER TABLE "X" ADD COLUMN "a" TEXT DEFAULT ${tag}it's${tag}, ADD COLUMN "b" TEXT NOT NULL;`;

    const result = runGuard(sql);

    assert.equal(result.status, 1, `${kind} tag: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/, `${kind} tag`);
    assert.match(result.stderr, /"b" TEXT NOT NULL/, `${kind} tag`);
  }
});

test('every non-ASCII dollar-quote tag form does not hide a later rename', () => {
  for (const [kind, tag] of NON_ASCII_TAGS) {
    const sql = `COMMENT ON TABLE "X" IS ${tag}it's${tag};\nALTER TABLE "Y" RENAME "a" TO "b";`;

    const result = runGuard(sql);

    assert.equal(result.status, 1, `${kind} tag: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/, `${kind} tag`);
  }
});

test('a real DEFAULT followed by a dollar-quoted literal still passes', () => {
  const sql = `ALTER TABLE "X" ADD COLUMN "a" TEXT NOT NULL DEFAULT $$it's$$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('still blocks ADD COLUMN NOT NULL inside a DO block or function body', () => {
  const sql =
    `DO $$ BEGIN ALTER TABLE "X" ADD COLUMN "a" TEXT NOT NULL; END $$;\n` +
    `CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN ALTER TABLE "Y" ADD COLUMN "b" TEXT NOT NULL; END $fn$ LANGUAGE plpgsql;\n` +
    `DO $$ BEGIN ALTER TABLE "Z" ADD COLUMN "c" TEXT NOT NULL DEFAULT 'it''s'; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? [];
  assert.equal(findings.length, 2, result.stderr);
  assert.match(result.stderr, /"a" TEXT NOT NULL/);
  assert.match(result.stderr, /"b" TEXT NOT NULL/);
});

test('still blocks NOT NULL changes run from a string literal', () => {
  const sql =
    `DO 'BEGIN ALTER TABLE "A" ADD COLUMN "a" TEXT NOT NULL; END';\n` +
    `DO $$ BEGIN EXECUTE 'ALTER TABLE "B" ADD COLUMN "b" TEXT NOT NULL'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'ALTER TABLE "C" ALTER COLUMN "c" SET NOT NULL'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'ALTER TABLE "D" ADD COLUMN "d" TEXT NOT NULL DEFAULT ''x'''; END $$;\n` +
    `ALTER TABLE "E" ADD COLUMN "e" TEXT NOT NULL DEFAULT 'it''s', ADD COLUMN "f" TEXT CHECK ("f" <> 'default');`;

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/\[(ADD COLUMN NOT NULL \(no DEFAULT\)|ALTER COLUMN SET NOT NULL)\]/g) ?? [];
  assert.equal(findings.length, 3, result.stderr);
  assert.match(result.stderr, /"a" TEXT NOT NULL/);
  assert.match(result.stderr, /"b" TEXT NOT NULL/);
  assert.match(result.stderr, /"c" SET NOT NULL/);
});

test('blocks NOT NULL clauses split across an EXECUTE expression', () => {
  // Regression for KAN-2627: each literal is scanned on its own, so the
  // required-column clause split across `||` concatenation used to pass.
  const sql =
    `DO $$ BEGIN EXECUTE 'ALTER TABLE "X" ADD COLUMN "c" TEXT NOT ' || 'NULL'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'ALTER TABLE "Y" ALTER COLUMN "c" SET NOT ' || 'NULL'; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[ADD COLUMN NOT NULL \(no DEFAULT\)\] \(statement\): ADD COLUMN "c" TEXT NOT NULL/);
  assert.match(result.stderr, /\[ALTER COLUMN SET NOT NULL\] \(statement\): ALTER COLUMN "c" SET NOT NULL/);
});

test('blocks NOT NULL clauses built by format() or dollar-quoted EXECUTE', () => {
  const sql =
    `DO $$ BEGIN EXECUTE format('ALTER TABLE %I ADD COLUMN %I TEXT NOT NULL', 'X', 'c'); END $$;\n` +
    `DO $$ BEGIN EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET NOT NULL', 'Y', 'c'); END $$;\n` +
    `DO $$ BEGIN EXECUTE $q$ALTER TABLE "Z" ADD COLUMN "c" TEXT NOT NULL$q$; END $$;\n` +
    `DO $$ BEGIN EXECUTE $q$ALTER TABLE "W" ALTER COLUMN "c" SET NOT NULL$q$; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  const added = result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? [];
  const altered = result.stderr.match(/ALTER COLUMN SET NOT NULL/g) ?? [];
  assert.equal(added.length, 2, result.stderr);
  assert.equal(altered.length, 2, result.stderr);
});

test('keeps non-executed literals as data for required-column checks', () => {
  const sql =
    `COMMENT ON TABLE "X" IS 'ALTER TABLE "X" ADD COLUMN "c" TEXT NOT NULL';\n` +
    `SELECT 'ALTER TABLE "X" ALTER COLUMN "c" SET NOT NULL';\n` +
    `DO $$ BEGIN RAISE NOTICE 'ALTER TABLE "Y" ADD COLUMN "c" TEXT NOT NULL'; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('does not mistake an unquoted execute identifier for dynamic SQL', () => {
  // Regression for KAN-2627 review: the word `execute` in ADD/ALTER/TABLE/RENAME
  // position is an ordinary identifier, not a plpgsql EXECUTE statement.
  const sql =
    `DO $$ BEGIN ALTER TABLE "X" ADD COLUMN execute TEXT NOT NULL; END $$;\n` +
    `DO $$ BEGIN ALTER TABLE "X" ALTER COLUMN execute SET NOT NULL; END $$;\n` +
    `DO $$ BEGIN ALTER TABLE execute ADD COLUMN c TEXT NOT NULL; END $$;\n` +
    `DO $$ BEGIN ALTER TABLE execute ALTER COLUMN c SET NOT NULL; END $$;\n` +
    `DO $$ BEGIN ALTER TABLE "X" RENAME execute TO y; END $$;\n` +
    `DO $$ BEGIN ALTER TABLE "X" ADD COLUMN "execute" TEXT NOT NULL; END $$;\n` +
    `CREATE FUNCTION f() RETURNS void AS $$ BEGIN ALTER TABLE "X" ADD COLUMN execute TEXT NOT NULL; END $$ LANGUAGE plpgsql;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.equal((result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? []).length, 4, result.stderr);
  assert.equal((result.stderr.match(/ALTER COLUMN SET NOT NULL/g) ?? []).length, 2, result.stderr);
  assert.match(result.stderr, /ADD COLUMN execute TEXT NOT NULL/);
  assert.match(result.stderr, /ALTER COLUMN execute SET NOT NULL/);
  assert.match(result.stderr, /ADD COLUMN "execute" TEXT NOT NULL/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 5\)/);
});

test('blocks required-column clauses hidden behind unresolved EXECUTE expressions', () => {
  // Regression for KAN-2627 review: variable-executed SQL, concat() arguments
  // and scalar subqueries must not be flattened to placeholders or treated as
  // non-executed data.
  const sql =
    `DO $$ DECLARE stmt text := 'ALTER TABLE x ADD COLUMN c TEXT NOT NULL'; BEGIN EXECUTE stmt; END $$;\n` +
    `DO $$ DECLARE stmt text; BEGIN stmt := 'ALTER TABLE x ALTER COLUMN c SET NOT NULL'; EXECUTE stmt; END $$;\n` +
    `DO $$ BEGIN EXECUTE concat('ALTER TABLE x ADD COLUMN c TEXT NOT ', 'NULL'); END $$;\n` +
    `DO $$ BEGIN EXECUTE (SELECT 'ALTER TABLE x ALTER COLUMN c SET NOT NULL'); END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.equal((result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? []).length, 2, result.stderr);
  assert.equal((result.stderr.match(/ALTER COLUMN SET NOT NULL/g) ?? []).length, 2, result.stderr);
});

test('blocks expression-position plpgsql EXECUTE forms', () => {
  // Regression for KAN-2627 review: FOR ... IN EXECUTE, RETURN QUERY EXECUTE
  // and OPEN ... FOR EXECUTE run dynamic SQL in expression position, not only
  // at the start of a plpgsql statement.
  const sql =
    `DO $$ DECLARE r record; BEGIN FOR r IN EXECUTE 'ALTER TABLE x ADD COLUMN c TEXT NOT NULL' LOOP NULL; END LOOP; END $$;\n` +
    `CREATE FUNCTION f() RETURNS SETOF record AS $$ BEGIN RETURN QUERY EXECUTE 'ALTER TABLE y ALTER COLUMN c SET NOT NULL'; END $$ LANGUAGE plpgsql;\n` +
    `DO $$ DECLARE c refcursor; BEGIN OPEN c FOR EXECUTE 'ALTER TABLE z ADD COLUMN d TEXT NOT NULL'; END $$;\n` +
    `DO $$ DECLARE r record; BEGIN FOR r IN EXECUTE 'ALTER TABLE t RENAME TO u' LOOP NULL; END LOOP; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.equal((result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? []).length, 2, result.stderr);
  assert.match(result.stderr, /ALTER COLUMN SET NOT NULL/);
  assert.match(result.stderr, /\[RENAME TABLE\]/);
});

test('scans format() value arguments and variables for clauses and renames', () => {
  // Regression for KAN-2627 review: format() %s interpolates an argument as
  // raw SQL, so both literal arguments and variables assigned SQL text must be
  // scanned for required-column and rename clauses.
  const sql =
    `DO $$ BEGIN EXECUTE format('%s', 'ALTER TABLE x ADD COLUMN c TEXT NOT NULL'); END $$;\n` +
    `DO $$ DECLARE stmt text := 'ALTER TABLE y ADD COLUMN d TEXT NOT NULL'; BEGIN EXECUTE format('%s', stmt); END $$;\n` +
    `DO $$ BEGIN EXECUTE format('%s', 'ALTER TABLE z RENAME TO w'); END $$;\n` +
    `DO $$ DECLARE stmt text := 'ALTER TABLE v RENAME TO u'; BEGIN EXECUTE format('%s', stmt); END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.equal((result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? []).length, 2, result.stderr);
  assert.equal((result.stderr.match(/\[RENAME TABLE\]/g) ?? []).length, 2, result.stderr);
});

test('composes format() %s placeholders with their argument text before scanning', () => {
  // Regression for KAN-2627 review: PostgreSQL substitutes %s arguments as raw
  // SQL, so a clause split between the format string and its argument must be
  // composed into one statement scope before required-column and rename checks.
  const sql =
    `DO $$ BEGIN EXECUTE format('ALTER TABLE x %s', 'ADD COLUMN c TEXT NOT NULL'); END $$;\n` +
    `DO $$ BEGIN EXECUTE format('ALTER TABLE x %s', 'RENAME TO y'); END $$;\n` +
    `DO $$ BEGIN EXECUTE format('ALTER TABLE x ALTER COLUMN c SET NOT %s', 'NULL'); END $$;\n` +
    `DO $$ BEGIN EXECUTE format('%s', 'ALTER TABLE x ADD COLUMN c TEXT NOT ') || 'NULL'; END $$;\n` +
    `DO 'BEGIN EXECUTE format(''ALTER TABLE x %s'', ''ADD COLUMN d TEXT NOT NULL''); END';`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.equal((result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? []).length, 3, result.stderr);
  assert.equal((result.stderr.match(/ALTER COLUMN SET NOT NULL/g) ?? []).length, 1, result.stderr);
  assert.equal((result.stderr.match(/\[RENAME TABLE\]/g) ?? []).length, 1, result.stderr);
});

test('a doubled quote inside a dollar body does not hide a later unsafe clause', () => {
  // The dollar-quoted body is literal code: its inner `''` must stay a SQL
  // escape, not be decoded before the body is scanned.
  const sql =
    `DO $$ BEGIN ALTER TABLE "Z" ADD COLUMN "c" TEXT NOT NULL DEFAULT 'it''s', ADD COLUMN "d" TEXT NOT NULL; END $$;\n` +
    `DO $$ BEGIN ALTER TABLE "Y" ADD COLUMN "e" TEXT NOT NULL DEFAULT 'it''s'; ALTER TABLE "Y" ADD COLUMN "f" TEXT NOT NULL; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? [];
  assert.equal(findings.length, 2, result.stderr);
  assert.match(result.stderr, /"d" TEXT NOT NULL/);
  assert.match(result.stderr, /"f" TEXT NOT NULL/);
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

test('allows DROP NOT NULL and DROP DEFAULT after unquoted non-ASCII column names', () => {
  const sql =
    'ALTER TABLE "X" ALTER école DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER école DROP DEFAULT;\n' +
    'ALTER TABLE "X" ALTER "école" DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER x DROP NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('allows DROP NOT NULL and DROP DEFAULT after symbol, emoji and combining-mark columns', () => {
  // PostgreSQL accepts any non-ASCII code point in an unquoted identifier, so
  // wordBeforeText must walk the whole name or the subaction is mistaken for a
  // table-level DROP COLUMN (KAN-2656).
  const sql =
    'ALTER TABLE "X" ALTER ©col DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER 😀col DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER col© DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER e\u0301col DROP DEFAULT;\n' +
    'ALTER TABLE "X" ALTER "©col" DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER x DROP NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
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

test('does not flag DROP TABLE for temporary tables created in the same migration', () => {
  // Regression: a TEMP table is session-local, so creating and dropping it in
  // one migration is not a destructive schema change (KAN-2670).
  const sql =
    'CREATE TEMP TABLE "_EmailLog_delivery_ranked" AS SELECT 1;\n' +
    'DROP TABLE "_EmailLog_delivery_ranked";\n' +
    'CREATE TEMPORARY TABLE IF NOT EXISTS scratch (id int);\n' +
    'DROP TABLE IF EXISTS scratch;\n' +
    'CREATE LOCAL TEMP TABLE "pg_temp"."Quoted Name" (id int);\n' +
    'DROP TABLE "pg_temp"."Quoted Name";\n' +
    'CREATE TEMP TABLE "pg_temp"."Bare Name" (id int);\n' +
    'DROP TABLE "Bare Name";\n' +
    'CREATE GLOBAL TEMPORARY TABLE schema.scratch2 (id int);\n' +
    'DROP TABLE schema.scratch2;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('still flags persistent DROP TABLE when a temporary table exists', () => {
  const sql =
    'CREATE TEMP TABLE scratch (id int);\n' +
    'DROP TABLE public.scratch;\n' +
    'DROP TABLE persistent;\n' +
    '-- CREATE TEMP TABLE "Gone";\n' +
    'DROP TABLE "Gone";';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 5\)/);
});

test('does not treat non-executed data or function bodies as temporary-table creations', () => {
  const sql =
    'COMMENT ON SCHEMA public IS $$CREATE TEMP TABLE "Gone" (id int)$$;\n' +
    'DROP TABLE "Gone";\n' +
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN CREATE TEMP TABLE gone (id int); END $$;\n' +
    'DROP TABLE gone;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 4\)/);
});

test('keeps DROP TABLE inside a function body flagged even when a temporary table exists', () => {
  const sql =
    'CREATE TEMP TABLE gone (id int);\n' +
    'CREATE FUNCTION drop_it() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DROP TABLE gone; END $$;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /\(line 1\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
});

test('flags a second DROP TABLE after the temporary table was consumed', () => {
  const sql =
    'CREATE TEMP TABLE gone (id int);\n' +
    'DROP TABLE gone;\n' +
    'DROP TABLE gone;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /\(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
});

test('does not let a later CREATE TEMP TABLE excuse an earlier DROP TABLE', () => {
  const sql = 'DROP TABLE "Gone";\nCREATE TEMP TABLE "Gone" (id int);';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
});

test('folds only ASCII letters when matching temporary table names', () => {
  const unquotedCreated = runGuard(
    'CREATE TEMP TABLE Ä (id int);\nDROP TABLE "ä";'
  );
  assert.equal(unquotedCreated.status, 1, unquotedCreated.stderr);
  assert.match(unquotedCreated.stderr, /\[DROP TABLE\] \(line 2\)/);

  const quotedCreated = runGuard(
    'CREATE TEMP TABLE "ä" (id int);\nDROP TABLE Ä;'
  );
  assert.equal(quotedCreated.status, 1, quotedCreated.stderr);
  assert.match(quotedCreated.stderr, /\[DROP TABLE\] \(line 2\)/);
});

test('allows a top-level DROP TABLE after an unconditional DO block creates the temporary table', () => {
  const sql =
    'DO $$ BEGIN CREATE TEMP TABLE gone (id int); END $$;\n' +
    'DROP TABLE gone;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('does not let a conditional DO body excuse a persistent DROP TABLE', () => {
  const sql =
    'DO $$ BEGIN IF true THEN CREATE TEMP TABLE "Gone" (id int); END IF; END $$;\n' +
    'DROP TABLE "Gone";';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
});

test('keeps a DROP TABLE inside a DO body flagged even for a live temporary table', () => {
  const sql =
    'CREATE TEMP TABLE gone (id int);\n' +
    'DO $$ BEGIN DROP TABLE gone; END $$;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
});

test('does not register a U&-escaped temporary table under a misparsed name', () => {
  const created = runGuard(
    'CREATE TEMP TABLE U&"foo" (id int);\n' +
    'DROP TABLE u;'
  );
  assert.equal(created.status, 1, created.stderr);
  assert.match(created.stderr, /\[DROP TABLE\] \(line 2\)/);

  const misparsed = runGuard(
    'CREATE TEMP TABLE U&"foo" (id int);\n' +
    'DROP TABLE "&""foo";'
  );
  assert.equal(misparsed.status, 1, misparsed.stderr);
  assert.match(misparsed.stderr, /\[DROP TABLE\] \(line 2\)/);

  const dropped = runGuard(
    'CREATE TEMP TABLE u (id int);\n' +
    'DROP TABLE U&"foo";'
  );
  assert.equal(dropped.status, 1, dropped.stderr);
  assert.match(dropped.stderr, /\[DROP TABLE\] \(line 2\)/);
});

test('clears tracked temporary tables on DISCARD TEMP, TEMPORARY and ALL', () => {
  for (const mode of ['TEMP', 'TEMPORARY', 'ALL']) {
    const result = runGuard(
      'CREATE TEMP TABLE gone (id int);\n' +
        `DISCARD ${mode};\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${mode}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
  }

  const recreated = runGuard(
    'CREATE TEMP TABLE gone (id int);\n' +
      'DISCARD ALL;\n' +
      'CREATE TEMP TABLE gone (id int);\n' +
      'DROP TABLE gone;'
  );
  assert.equal(recreated.status, 0, recreated.stderr);
});

test('does not treat SQL-standard BEGIN ATOMIC function bodies as executable', () => {
  const createsInside = runGuard(
    'CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC CREATE TEMP TABLE gone (id int); END;\n' +
      'DROP TABLE gone;'
  );
  assert.equal(createsInside.status, 1, createsInside.stderr);
  assert.match(createsInside.stderr, /\[DROP TABLE\] \(line 2\)/);

  const dropsInside = runGuard(
    'CREATE TEMP TABLE gone (id int);\n' +
      'CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC DROP TABLE gone; END;'
  );
  assert.equal(dropsInside.status, 1, dropsInside.stderr);
  assert.match(dropsInside.stderr, /\[DROP TABLE\] \(line 2\)/);
});

test('masks a SQL-standard function body through nested CASE expressions', () => {
  const sql =
    'CREATE TEMP TABLE keep (id int);\n' +
    'CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC\n' +
    '  SELECT CASE WHEN true THEN 1 ELSE 0 END;\n' +
    '  CREATE TEMP TABLE gone (id int);\n' +
    'END;\n' +
    'DROP TABLE keep;';
  const kept = runGuard(sql);
  assert.equal(kept.status, 0, kept.stderr);

  const dropped = runGuard(`${sql}\nDROP TABLE gone;`);
  assert.equal(dropped.status, 1, dropped.stderr);
  assert.match(dropped.stderr, /\[DROP TABLE\] \(line 7\)/);
});

test('does not end SQL-standard body masking on a non-ASCII identifier starting with END', () => {
  for (const suffix of ['©', '😀']) {
    const sql =
      'CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC\n' +
      `  SELECT 0 AS end${suffix};\n` +
      '  CREATE TEMP TABLE gone (id int);\n' +
      'END;\n' +
      'DROP TABLE gone;';
    const result = runGuard(sql);
    assert.equal(result.status, 1, `${suffix}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 5\)/, suffix);
  }
});

test('clears tracked temporary tables on DISCARD inside a DO block', () => {
  for (const statement of ['DISCARD TEMP;', 'DISCARD TEMPORARY;', 'DISCARD ALL;']) {
    const result = runGuard(
      'CREATE TEMP TABLE gone (id int);\n' +
        `DO $$ BEGIN ${statement} END $$;\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${statement}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/, statement);
  }

  const dynamic = runGuard(
    'CREATE TEMP TABLE gone (id int);\n' +
      "DO $$ BEGIN EXECUTE 'DISCARD TEMP'; END $$;\n" +
      'DROP TABLE gone;'
  );
  assert.equal(dynamic.status, 1, dynamic.stderr);
  assert.match(dynamic.stderr, /\[DROP TABLE\] \(line 3\)/);

  const unresolved = runGuard(
    'CREATE TEMP TABLE gone (id int);\n' +
      "DO $$ DECLARE cmd text := 'DISCARD TEMP'; BEGIN EXECUTE cmd; END $$;\n" +
      'DROP TABLE gone;'
  );
  assert.equal(unresolved.status, 1, unresolved.stderr);
  assert.match(unresolved.stderr, /\[DROP TABLE\] \(line 3\)/);
});

test('clears temporary tables rolled back in an explicit transaction', () => {
  for (const end of ['ROLLBACK', 'ABORT']) {
    const result = runGuard(
      'BEGIN;\n' +
        'CREATE TEMP TABLE gone (id int);\n' +
        `${end};\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${end}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 4\)/, end);
  }

  const savepoint = runGuard(
    'BEGIN;\n' +
      'CREATE TEMP TABLE keep (id int);\n' +
      'SAVEPOINT s;\n' +
      'CREATE TEMP TABLE gone (id int);\n' +
      'ROLLBACK TO SAVEPOINT s;\n' +
      'DROP TABLE keep;\n' +
      'DROP TABLE gone;'
  );
  assert.equal(savepoint.status, 1, savepoint.stderr);
  assert.doesNotMatch(savepoint.stderr, /\(line 6\)/);
  assert.match(savepoint.stderr, /\[DROP TABLE\] \(line 7\)/);

  const baseline = runGuard(
    'CREATE TEMP TABLE keep (id int);\n' +
      'BEGIN;\n' +
      'CREATE TEMP TABLE gone (id int);\n' +
      'ROLLBACK;\n' +
      'DROP TABLE keep;\n' +
      'DROP TABLE gone;'
  );
  assert.equal(baseline.status, 1, baseline.stderr);
  assert.doesNotMatch(baseline.stderr, /\(line 5\)/);
  assert.match(baseline.stderr, /\[DROP TABLE\] \(line 6\)/);
});

test('drops ON COMMIT DROP temporary tables when the transaction commits', () => {
  const dropped = runGuard(
    'BEGIN;\n' +
      'CREATE TEMP TABLE gone (id int) ON COMMIT DROP;\n' +
      'COMMIT;\n' +
      'DROP TABLE gone;'
  );
  assert.equal(dropped.status, 1, dropped.stderr);
  assert.match(dropped.stderr, /\[DROP TABLE\] \(line 4\)/);

  const kept = runGuard(
    'BEGIN;\n' +
      'CREATE TEMP TABLE keep (id int);\n' +
      'COMMIT;\n' +
      'DROP TABLE keep;'
  );
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /no destructive statements found/);
});

test('drops ON COMMIT DROP temporary tables at the end of an implicit statement transaction', () => {
  const cases = [
    ['CREATE TEMP TABLE gone (id int) ON COMMIT DROP;\nDROP TABLE gone;', 2],
    ['DO $$ BEGIN CREATE TEMP TABLE gone (id int) ON COMMIT DROP; END $$;\nDROP TABLE gone;', 2],
    ['CREATE TEMP TABLE gone (id int) ON COMMIT DROP;\nBEGIN;\nDROP TABLE gone;', 3],
  ];
  for (const [sql, line] of cases) {
    const result = runGuard(sql);
    assert.equal(result.status, 1, `${sql}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`\\[DROP TABLE\\] \\(line ${line}\\)`), sql);
  }
});

test('clears tracked temporary tables on dynamic DISCARD built by assignment expressions inside DO', () => {
  const statements = [
    "DO $$ DECLARE cmd text := 'DISCARD ' || 'TEMP'; BEGIN EXECUTE cmd; END $$;",
    "DO $$ DECLARE cmd text := concat('DISCARD ', 'TEMP'); BEGIN EXECUTE cmd; END $$;",
    "DO $$ DECLARE mode text := 'TEMP'; BEGIN EXECUTE 'DISCARD ' || mode; END $$;",
    "DO $$ DECLARE cmd text := format('DISCARD %s', 'TEMP'); BEGIN EXECUTE cmd; END $$;",
    "DO $$ BEGIN EXECUTE 'DISCARD ' || 'TEMP'; END $$;",
    "DO $$ BEGIN EXECUTE concat('DISCARD ', 'TEMP'); END $$;",
    "DO $$ BEGIN EXECUTE format('DISCARD %s', 'TEMP'); END $$;",
    "DO $$ BEGIN EXECUTE 'DISCARD ' || lower('TEMP'); END $$;",
  ];
  for (const statement of statements) {
    const result = runGuard(
      'CREATE TEMP TABLE gone (id int);\n' +
        `${statement}\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${statement}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/, statement);
  }
});

test('consumes temporary tables dropped by dynamic DROP TABLE inside DO', () => {
  const statements = [
    "DO $$ BEGIN EXECUTE 'DROP ' || 'TABLE gone'; END $$;",
    "DO $$ BEGIN EXECUTE concat('DROP ', 'TABLE gone'); END $$;",
    "DO $$ BEGIN EXECUTE format('DROP %s', 'TABLE gone'); END $$;",
    "DO $$ BEGIN EXECUTE format('DROP TABLE %I', 'gone'); END $$;",
    "DO $$ BEGIN EXECUTE 'DROP TABLE ' || quote_ident('gone'); END $$;",
    "DO $$ DECLARE cmd text := 'DROP ' || 'TABLE gone'; BEGIN EXECUTE cmd; END $$;",
    "DO $$ DECLARE cmd text := concat('DROP ', 'TABLE gone'); BEGIN EXECUTE cmd; END $$;",
    "DO $$ DECLARE cmd text := format('DROP %s', 'TABLE gone'); BEGIN EXECUTE cmd; END $$;",
  ];
  for (const statement of statements) {
    const result = runGuard(
      'CREATE TEMP TABLE gone (id int);\n' +
        `${statement}\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${statement}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/, statement);
  }
});

test('decodes E-string escapes in DO bodies so dynamic drops consume temporary tables', () => {
  const variants = [
    String.raw`DO E'BEGIN EXECUTE \'DROP\x20TABLE gone\'; END';`,
    String.raw`DO E'BEGIN EXECUTE \'DROP\040TABLE gone\'; END';`,
    String.raw`DO E'BEGIN EXECUTE \'DROP\u0020TABLE gone\'; END';`,
    String.raw`DO E'BEGIN EXECUTE \'DROP\U00000020TABLE gone\'; END';`,
  ];
  for (const statement of variants) {
    const result = runGuard(
      'CREATE TEMP TABLE gone (id int);\n' +
        `${statement}\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${statement}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/, statement);
  }

  const uncalled = runGuard(
    'CREATE TEMP TABLE gone (id int);\n' +
      String.raw`DO E'BEGIN EXECUTE \'DROP\040TABLE gone\'; END';` +
      '\nDROP TABLE gone;'
  );
  assert.equal(uncalled.status, 1, uncalled.stderr);
  assert.match(uncalled.stderr, /\[DROP TABLE\] \(line 3\)/);

  const untouched = runGuard(
    'CREATE TEMP TABLE gone (id int);\n' +
      "DO E'BEGIN NULL; END';\n" +
      'DROP TABLE gone;'
  );
  assert.equal(untouched.status, 0, untouched.stderr);
  assert.match(untouched.stdout, /no destructive statements found/);
});

test('decodes E-string escapes in DO bodies so dynamic DISCARD clears temporary tables', () => {
  const variants = [
    String.raw`DO E'BEGIN EXECUTE \'DISCARD\x20TEMP\'; END';`,
    String.raw`DO E'BEGIN EXECUTE \'DISCARD\040TEMP\'; END';`,
    String.raw`DO E'BEGIN EXECUTE \'DISCARD\u0020TEMP\'; END';`,
    String.raw`DO E'BEGIN EXECUTE \'DISCARD\U00000020TEMP\'; END';`,
    String.raw`DO E'BEGIN EXECUTE \'DISCARD\x20TEMPORARY\'; END';`,
    String.raw`DO E'BEGIN EXECUTE \'DISCARD\x20ALL\'; END';`,
  ];
  for (const statement of variants) {
    const result = runGuard(
      'CREATE TEMP TABLE gone (id int);\n' +
        `${statement}\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${statement}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/, statement);
  }
});

test('decodes U& Unicode escape string bodies and UESCAPE clauses in DO blocks', () => {
  const variants = [
    String.raw`DO U&'BEGIN EXECUTE ''DROP\0020TABLE gone''; END';`,
    String.raw`DO U&'BEGIN EXECUTE ''DROP\+000020TABLE gone''; END';`,
    String.raw`DO U&'BEGIN EXECUTE ''DROP!0020TABLE gone''; END' UESCAPE '!';`,
    String.raw`DO U&'BEGIN EXECUTE ''DROP!0020TABLE gone''; END' UESCAPE E'!';`,
    String.raw`DO U&'BEGIN EXECUTE ''DROP!0020TABLE gone''; END' UESCAPE E'\041';`,
    String.raw`DO U&'BEGIN EXECUTE ''DROP!0020TABLE gone''; END' UESCAPE E'\x21';`,
    String.raw`DO U&'BEGIN EXECUTE ''DISCARD\0020TEMP''; END';`,
    String.raw`DO U&'BEGIN EXECUTE ''DISCARD\+000020TEMP''; END';`,
    String.raw`DO U&'BEGIN EXECUTE ''DISCARD!0020TEMP''; END' UESCAPE '!';`,
    String.raw`DO U&'BEGIN EXECUTE ''DISCARD!0020TEMP''; END' UESCAPE e'!';`,
  ];
  for (const statement of variants) {
    const result = runGuard(
      'CREATE TEMP TABLE gone (id int);\n' +
        `${statement}\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${statement}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/, statement);
  }
});

test('accepts dollar-quoted UESCAPE clauses in U& code bodies and stays conservative when unresolved', () => {
  const variants = [
    String.raw`DO U&'BEGIN EXECUTE ''DROP!0020TABLE gone''; END' UESCAPE $$!$$;`,
    String.raw`DO U&'BEGIN EXECUTE ''DROP!0020TABLE gone''; END' UESCAPE $esc$!$esc$;`,
    String.raw`DO U&'BEGIN EXECUTE ''DISCARD!0020TEMP''; END' UESCAPE $$!$$;`,
  ];
  for (const statement of variants) {
    const result = runGuard(
      'CREATE TEMP TABLE gone (id int);\n' +
        `${statement}\n` +
        'DROP TABLE gone;'
    );
    assert.equal(result.status, 1, `${statement}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/, statement);
  }

  const untouched = runGuard(
    'CREATE TEMP TABLE gone (id int);\n' +
      String.raw`DO U&'BEGIN NULL; END' UESCAPE $$!$$;` +
      '\nDROP TABLE gone;'
  );
  assert.equal(untouched.status, 0, untouched.stderr);
  assert.match(untouched.stdout, /no destructive statements found/);

  const unresolved = runGuard(
    'CREATE TEMP TABLE gone (id int);\n' +
      String.raw`DO U&'BEGIN NULL; END' UESCAPE $$!!$$;` +
      '\nDROP TABLE gone;'
  );
  assert.equal(unresolved.status, 1, unresolved.stderr);
  assert.match(unresolved.stderr, /\[DROP TABLE\] \(line 3\)/);
});

test('ignores DROP keywords in SQL comments', () => {
  const sql =
    '-- DROP TABLE is only a comment\n' +
    '/* DROP COLUMN "gone"; DROP TABLE "gone" */\n' +
    'ALTER TABLE "X" ADD COLUMN "safe" TEXT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('ignores DROP keywords in nested block comments', () => {
  const sql =
    '/* outer /* inner */ DROP TABLE "Gone"; */\n' +
    'ALTER TABLE "X" ADD COLUMN "safe" TEXT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('ignores DROP keywords in string literals and quoted identifiers', () => {
  const sql =
    'ALTER TABLE "X" ALTER COLUMN "label" SET DEFAULT \'DROP TABLE\';\n' +
    'ALTER TABLE "X" ADD COLUMN "DROP COLUMN" TEXT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('ignores DROP keywords in escaped string literals and quoted identifiers', () => {
  const sql =
    'ALTER TABLE "X" ALTER COLUMN "label" SET DEFAULT \'it\'\'s a DROP TABLE\';\n' +
    'ALTER TABLE "X" ADD COLUMN "weird""DROP CONSTRAINT" TEXT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('still blocks real DROP statements next to comments and quoted content', () => {
  const sql =
    'ALTER TABLE "X" ALTER COLUMN "label" SET DEFAULT \'keep\'; -- DROP TABLE "not-real"\n' +
    '/* note */ DROP TABLE "Gone";\n' +
    'ALTER TABLE "X" DROP COLUMN "gone";';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 3\)/);
});

test('reports the real DROP line after a comment line', () => {
  const sql = '-- DROP TABLE "fake";\nDROP TABLE "Gone";';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
});

test('quotes and comment markers inside a dollar-quoted body do not hide a later DROP', () => {
  const sql =
    'COMMENT ON TABLE "X" IS $$it\'s -- /* $$;\n' +
    'DROP TABLE "Gone";\n' +
    'COMMENT ON TABLE "Y" IS $tag$it\'s$tag$; ALTER TABLE "X" DROP COLUMN "gone";\n' +
    'ALTER TABLE "Z" ALTER COLUMN "a" SET DEFAULT \'b\';';
  const result = runGuard(sql);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 3\)/);
});

test('still blocks a DROP inside a DO block body', () => {
  const result = runGuard('DO $$ BEGIN DROP TABLE "Gone"; END $$;');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
});

test('a backslash-escaped quote in an E string does not hide a later DROP', () => {
  const sql =
    'ALTER TABLE "X" ALTER COLUMN "l" SET DEFAULT E\'it\\\'s DROP TABLE\';\n' +
    'DROP TABLE "Gone";\n' +
    'ALTER TABLE "Y" ALTER COLUMN "m" SET DEFAULT \'q\';';
  const result = runGuard(sql);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.doesNotMatch(result.stderr, /\(line 1\)/);
});

test('blocks DROP statements built by a split EXECUTE expression', () => {
  // Regression for KAN-2650: each EXECUTE literal used to be scanned on its
  // own, so DROP and its object keyword split across `||` passed unnoticed.
  const sql =
    `DO $$ BEGIN EXECUTE 'DROP ' || 'TABLE "Y"'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'ALTER TABLE "Y" DROP ' || 'COLUMN "c"'; END $$;\n` +
    `DO $$ BEGIN EXECUTE format('DROP TABLE %I', 'Z'); END $$;\n` +
    `DO $$ BEGIN EXECUTE $q$DROP TABLE "W"$q$; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  const tables = result.stderr.match(/\[DROP TABLE\]/g) ?? [];
  const columns = result.stderr.match(/\[DROP COLUMN\]/g) ?? [];
  assert.equal(tables.length, 3, result.stderr);
  assert.equal(columns.length, 1, result.stderr);
});

test('blocks EXECUTE DROP payloads with PostgreSQL-valid non-ASCII dollar-quote tags', () => {
  // Regression for the KAN-2650 review: readExecuteExpression used a narrower
  // tag pattern than dollarTagAt, so a non-ASCII symbol/emoji/digit/combining
  // dollar tag was not flattened and the DROP keyword inside it was missed.
  const sql =
    `DO $$ BEGIN EXECUTE $©$DROP TABLE "A"$©$; END $$;\n` +
    `DO $$ BEGIN EXECUTE $😀$DROP TABLE "B"$😀$; END $$;\n` +
    `DO $$ BEGIN EXECUTE $٣$DROP TABLE "C"$٣$; END $$;\n` +
    `DO $$ BEGIN EXECUTE $e\u0301$DROP TABLE "D"$e\u0301$; END $$;\n` +
    `DO $$ BEGIN EXECUTE $q$DROP TABLE "E"$q$; END $$;\n` +
    `DO $$ BEGIN EXECUTE $$DROP TABLE "F"$$; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  const tables = result.stderr.match(/\[DROP TABLE\]/g) ?? [];
  assert.equal(tables.length, 6, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 4\)/);
});

test('handles non-ASCII dollar-quote tags inside nested EXECUTE call arguments', () => {
  // The nested call parser (skipQuotedOrComment) must accept the same
  // PostgreSQL dollar-tag forms as dollarTagAt; otherwise a `)` inside the
  // argument closes the call early and the trailing DROP literal is misread.
  const sql =
    `DO $$ BEGIN EXECUTE 'SELECT ' || quote_ident($©$x)$©$) || '; DROP TABLE "Z"'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'SELECT ' || lower($😀$x)$😀$) || '; DROP TABLE "W"'; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  const tables = result.stderr.match(/\[DROP TABLE\]/g) ?? [];
  assert.equal(tables.length, 2, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
});

test('maps a split EXECUTE DROP to its original source line', () => {
  const sql = `DO $$
BEGIN
  EXECUTE 'DROP ' || 'TABLE "Y"';
END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
});

test('ignores DROP keywords in non-executed literals and comments inside code bodies', () => {
  const sql =
    `COMMENT ON TABLE "X" IS $$DROP TABLE "Y"$$;\n` +
    `SELECT $$DROP TABLE "Y"$$;\n` +
    `DO $$ BEGIN RAISE NOTICE 'DROP TABLE "Y"'; END $$;\n` +
    `DO $$ BEGIN /* DROP TABLE "Y"; */ END $$;\n` +
    `DO $$ BEGIN -- DROP TABLE "Y";\nEND $$;\n` +
    `DO $$ BEGIN ALTER TABLE "X" ALTER COLUMN "c" SET DEFAULT 'DROP TABLE'; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('still blocks a DROP in a single-quoted DO or function body', () => {
  const sql =
    `DO 'BEGIN DROP TABLE "A"; END';\n` +
    `DO LANGUAGE plpgsql E'BEGIN EXECUTE \\'DROP TABLE "B"\\'; END';\n` +
    `CREATE FUNCTION f() RETURNS void AS 'BEGIN ALTER TABLE "C" DROP COLUMN "c"; END' LANGUAGE plpgsql;\n` +
    `ALTER TABLE "D" ALTER COLUMN "d" SET DEFAULT 'DROP TABLE';`;
  const result = runGuard(sql);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 3\)/);
  assert.doesNotMatch(result.stderr, /\(line 4\)/);
});

test('decodes octal, hex, form-feed, and Unicode escapes in E-string literals', () => {
  // Regression for KAN-2695: PostgreSQL E-strings decode these escapes, so
  // escaped destructive keywords must be visible to the guard.
  const sql =
    `DO $$ BEGIN EXECUTE E'\\104ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'\\x44ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'\\u0044ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'\\U00000044ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'\\fDROP TABLE z'; END $$;\n` +
    `DO E'BEGIN \\104ROP TABLE z; END';`;
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  for (let line = 1; line <= 6; line++) {
    assert.match(result.stderr, new RegExp(`\\[DROP TABLE\\] \\(line ${line}\\)`));
  }
});

test('truncates overflow octal E-string escapes to a byte like PostgreSQL', () => {
  const sql =
    `DO $$ BEGIN EXECUTE E'\\504ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'\\777'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'\\104ROP TABLE z'; END $$;`;
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
});

test('decodes \\v E-string escapes as vertical-tab whitespace', () => {
  const sql =
    `DO $$ BEGIN EXECUTE E'\\vDROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'DROP\\vTABLE z'; END $$;\n` +
    `DO E'BEGIN \\vALTER TABLE x RENAME TO y; END';`;
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  for (let line = 1; line <= 3; line++) {
    assert.match(result.stderr, new RegExp(`\\[(DROP TABLE|RENAME TABLE)\\] \\(line ${line}\\)`));
  }
});

test('decodes E-string escapes before the NOT NULL clause check', () => {
  const sql = `DO E'BEGIN ALTER TABLE x \\101DD COLUMN c TEXT NOT NULL; END';`;
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
});

test('maps an octal escape that decodes to a newline to the original line', () => {
  const sql = "DO E'BEGIN\\012ALTER TABLE x RENAME TO y; END';";
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
});

test('does not over-decode doubled backslashes or incomplete E-string escapes', () => {
  const sql =
    `DO $$ BEGIN EXECUTE E'\\\\104ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE E'\\x4ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE '\\104ROP TABLE z'; END $$;\n` +
    `ALTER TABLE x ALTER COLUMN c SET DEFAULT E'\\104ROP TABLE z';`;
  const result = runGuard(sql);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('still blocks a DROP in a U& Unicode string code body', () => {
  const sql =
    `DO U&'BEGIN DROP TABLE "A"; END';\n` +
    `CREATE FUNCTION f() RETURNS void AS U&'BEGIN ALTER TABLE "B" DROP COLUMN "b"; END' LANGUAGE plpgsql;\n` +
    `ALTER TABLE "C" ALTER COLUMN "c" SET DEFAULT U&'DROP TABLE';`;
  const result = runGuard(sql);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
  assert.doesNotMatch(result.stderr, /\(line 3\)/);
});

test('detects DROP TABLE when the keywords span lines', () => {
  const result = runGuard('DROP\nTABLE "Gone";');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
});

test('detects DROP COLUMN and DROP CONSTRAINT split across lines', () => {
  const sql =
    'ALTER TABLE "X" DROP\nCOLUMN "gone";\n' + 'ALTER TABLE "X" DROP\nCONSTRAINT "x_pkey";';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP CONSTRAINT\] \(line 3\)/);
});

test('a DROP keyword in a comment does not span lines into a finding', () => {
  const sql = '-- DROP\nTABLE "fake";\nALTER TABLE "X" ADD COLUMN "safe" TEXT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags column operations without the optional COLUMN keyword', () => {
  // PostgreSQL allows ALTER TABLE operations to omit COLUMN, so hand-written
  // migrations using these spellings must still be guarded.
  const sql =
    'ALTER TABLE "X" DROP "gone";\n' +
    'ALTER TABLE "X" DROP IF EXISTS "gone";\n' +
    'ALTER TABLE "X" ADD "required" TEXT NOT NULL;\n' +
    'ALTER TABLE "X" ALTER "existing" SET NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
  assert.match(result.stderr, /"required" TEXT NOT NULL/);
  assert.match(result.stderr, /ALTER COLUMN SET NOT NULL/);
  assert.match(result.stderr, /"existing" SET NOT NULL/);
});

test('flags unquoted keyword-named columns in the optional COLUMN forms', () => {
  // Regression for KAN-1657: the fallback rejected every PostgreSQL object
  // keyword, so a column named type/value/index was missed even though those
  // words can only name the column after DROP/ADD/ALTER inside ALTER TABLE.
  const sql =
    'ALTER TABLE "X" DROP type;\n' +
    'ALTER TABLE "X" DROP IF EXISTS value;\n' +
    'ALTER TABLE "X" ADD index TEXT NOT NULL;\n' +
    'ALTER TABLE "X" ADD type TEXT NOT NULL;\n' +
    'ALTER TABLE "X" ALTER value SET NOT NULL;\n' +
    'ALTER TABLE "X" ALTER type SET NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
  const added = result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? [];
  assert.equal(added.length, 2, result.stderr);
  const altered = result.stderr.match(/ALTER COLUMN SET NOT NULL/g) ?? [];
  assert.equal(altered.length, 2, result.stderr);
});

test('does not flag non-column actions whose first word is a keyword', () => {
  const sql =
    'DROP INDEX "i";\n' +
    'ALTER TABLE "X" ADD CONSTRAINT "x_check" CHECK (true);\n' +
    'ALTER TABLE "X" ADD PRIMARY KEY ("a");\n' +
    'ALTER TABLE "X" ALTER CONSTRAINT "c" DEFERRABLE;\n' +
    'ALTER TABLE "X" ALTER "a" DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER "a" DROP DEFAULT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags unquoted non-ASCII column names in the optional COLUMN forms', () => {
  // Regression for KAN-1656: the optional-COLUMN fallback tested the first
  // letter with an ASCII-only pattern, so a bare `DROP école`, `ADD école …
  // NOT NULL` and `ALTER école SET NOT NULL` exited 0 while the quoted,
  // underscore-prefixed and explicit COLUMN spellings were flagged.
  const sql =
    'ALTER TABLE "X" DROP école;\n' +
    'ALTER TABLE "X" DROP IF EXISTS öffentlich;\n' +
    'ALTER TABLE public."X" ADD улица TEXT NOT NULL;\n' +
    'ALTER TABLE "X" ALTER 表 SET NOT NULL;\n' +
    'DO $$ BEGIN ALTER TABLE "X" DROP café; END $$;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
  assert.match(result.stderr, /улица TEXT NOT NULL/);
  assert.match(result.stderr, /ALTER COLUMN SET NOT NULL/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 5\)/);
});

test('flags a bare DROP after a table head that expands when uppercased', () => {
  // Regression for KAN-2021: `String#toUpperCase` turns `ß` into `SS`, so the
  // masked offset used to read the column fell two characters past the same
  // offset in the original SQL and `isColumnTarget` saw the semicolon.
  const sql =
    'ALTER TABLE fußballstraße DROP a;\n' +
    'alter table fußballstraße drop b;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
});

test('does not widen non-column operations for non-ASCII names', () => {
  const sql =
    'ALTER TABLE "X" ALTER "école" DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER "école" DROP DEFAULT;\n' +
    'ALTER TABLE "X" ALTER école DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER école DROP DEFAULT;\n' +
    'ALTER TABLE "X" ADD CONSTRAINT école_check CHECK (true);';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags names that start with a non-ASCII symbol or digit', () => {
  // Regression for KAN-1665: PostgreSQL identifies names byte by byte, so any
  // non-ASCII code point may start an unquoted name (`©col`, `٣col`), not just a
  // Unicode letter. The `[\p{L}_]` start class treated those names as
  // non-identifiers, so the optional-COLUMN and rename checks missed them.
  const sql =
    'ALTER TABLE ©t DROP ©col;\n' +
    'ALTER TABLE ٣t ADD ٣col TEXT NOT NULL;\n' +
    'ALTER TABLE ©t ALTER ©col SET NOT NULL;\n' +
    'ALTER TABLE ©t RENAME ©a TO "b";\n' +
    'ALTER TABLE ٣t RENAME TO "z";\n' +
    'ALTER TABLE ©t DROP "quoted";';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /٣col TEXT NOT NULL/);
  assert.match(result.stderr, /ALTER COLUMN SET NOT NULL/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 6\)/);
});

test('does not widen non-column operations for symbol-led names', () => {
  const sql =
    'ALTER TABLE ©t ALTER "col" DROP NOT NULL;\n' +
    'ALTER TABLE ٣t ALTER "col" DROP DEFAULT;\n' +
    'ALTER TABLE ©t ADD CONSTRAINT "check" CHECK (true);\n' +
    // The bare DROP keyword must stand alone: `©drop` is one identifier, not a
    // DROP action, so adding a nullable symbol-led column stays clean even when
    // the type is `int` or the name is the table of an ADD.
    'ALTER TABLE ©t ADD ©drop int;\n' +
    'ALTER TABLE ©drop ADD x int;\n' +
    // A `$` that is part of an unquoted identifier is not a dollar-quote delimiter.
    'ALTER TABLE x ADD foo$drop int;\n' +
    'ALTER TABLE foo$drop ADD y int;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('still blocks a DROP that immediately follows a dollar-quote delimiter', () => {
  // Regression for KAN-1665 review: the standalone-keyword gate treated the
  // opening tag's closing `$` as an identifier continuation character, so a
  // function or DO body whose first statement is DROP was missed.
  const sql =
    `CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$DROP TABLE "A";$$;\n` +
    `DO $$BEGIN EXECUTE $q$DROP TABLE "B"$q$; END$$;\n` +
    `DO $$DROP TABLE "C"; END$$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);

  const spaced = runGuard('DO $$ DROP TABLE "T"; END $$;');
  assert.equal(spaced.status, 1, spaced.stdout + spaced.stderr);
  assert.match(spaced.stderr, /\[DROP TABLE\] \(line 1\)/);
});

test('still flags the explicit COLUMN forms', () => {
  const sql =
    'ALTER TABLE "X" DROP COLUMN "gone";\n' +
    'ALTER TABLE "X" ADD COLUMN "required" TEXT NOT NULL;\n' +
    'ALTER TABLE "X" ALTER COLUMN "existing" SET NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
  assert.match(result.stderr, /ALTER COLUMN SET NOT NULL/);
});

test('does not treat other DROP/ADD/ALTER operations as column changes', () => {
  // Only a missing COLUMN keyword should widen the patterns; non-column
  // operations must keep behaving exactly as before.
  const sql =
    'ALTER TABLE "X" ALTER "a" DROP NOT NULL;\n' +
    'ALTER TABLE "X" ALTER "b" DROP DEFAULT;\n' +
    'ALTER TABLE "X" ADD CONSTRAINT "x_check" CHECK ("a" > 0);\n' +
    'ALTER TABLE "X" ADD PRIMARY KEY ("a");\n' +
    'ALTER INDEX "x_idx" RENAME TO "y_idx";';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('a bare DROP or a spaced ADD CONSTRAINT outside a column change is not flagged', () => {
  const sql =
    'ALTER TABLE "X"\n  ADD\n  CONSTRAINT "c" CHECK ("a" IS NOT NULL);\n' +
    'ALTER TABLE "X" ADD /* why */ CONSTRAINT "d" CHECK ("b" IS NOT NULL);\n' +
    'DROP ROUTINE f;\n' +
    'DROP TEXT SEARCH CONFIGURATION c;\n' +
    "DO $$ BEGIN\n  -- drop stale rows first\n  RAISE NOTICE 'drop shadow';\nEND $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags an enum-typed bare ADD and a bare DROP at the end of the input', () => {
  const result = runGuard('ALTER TABLE "X" ADD "e" "MyEnum" NOT NULL;\nALTER TABLE "X" DROP "y"');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /"e" "MyEnum" NOT NULL/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
});

test('flags hand-written column, table and constraint renames', () => {
  // Regression for KAN-1607: Prisma spells a rename as DROP + ADD, but raw SQL
  // can rename in place; migrate deploy then loses the old object.
  const sql =
    'ALTER TABLE "X" RENAME COLUMN "a" TO "b";\n' +
    'ALTER TABLE "Y" RENAME TO "Z";\n' +
    'ALTER TABLE "T" RENAME CONSTRAINT "old" TO "new";';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME CONSTRAINT\] \(line 3\)/);
});

test('flags a column rename without the optional COLUMN keyword', () => {
  const result = runGuard('ALTER TABLE "X" RENAME "a" TO "b";');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /RENAME "a" TO "b"/);
});

test('flags keyword-named and non-ASCII columns in the optional COLUMN form', () => {
  // The optional-COLUMN fallback must accept any identifier, including unquoted
  // PostgreSQL keywords used as column names and non-ASCII letters.
  const sql =
    'ALTER TABLE "X" RENAME type TO "t";\n' +
    'ALTER TABLE "X" RENAME value TO "v";\n' +
    'ALTER TABLE "X" RENAME index TO "i";\n' +
    'ALTER TABLE "X" RENAME user TO "u";\n' +
    'ALTER TABLE "X" RENAME table TO "t";\n' +
    'ALTER TABLE "X" RENAME café TO "c";';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/\[RENAME COLUMN\]/g) ?? [];
  assert.equal(findings.length, 6, result.stderr);
});

test('flags renames on Unicode-escaped quoted identifiers', () => {
  // PostgreSQL accepts U&"..." (with an optional UESCAPE '...' clause) as a
  // quoted identifier for table and column names (KAN-2667).
  const sql =
    'ALTER TABLE U&"x" RENAME TO y;\n' +
    'ALTER TABLE U&"x" RENAME COLUMN a TO b;\n' +
    'ALTER TABLE U&"x" RENAME a TO b;\n' +
    'ALTER TABLE "x" RENAME U&"a" TO b;\n' +
    'ALTER TABLE public.U&"x" RENAME TO y;\n' +
    "ALTER TABLE U&\"x\" UESCAPE '!' RENAME TO y;\n" +
    'ALTER TABLE U&"s".U&"x" RENAME U&"a" TO U&"b";\n' +
    'ALTER TABLE u&"x""y" RENAME TO "z";';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 6\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 7\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 8\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 8, result.stderr);
});

test('recognizes dollar-quoted UESCAPE clauses on Unicode-escaped identifiers', () => {
  // PostgreSQL accepts any Sconst as the UESCAPE value, including dollar-quoted
  // `$$!$$` and `$q$!$q$` forms. Consume the whole clause so the identifier
  // stays a single token before the RENAME action.
  const sql =
    'ALTER TABLE U&"x" UESCAPE $$!$$ RENAME TO y;\n' +
    'ALTER TABLE U&"x" UESCAPE $q$!$q$ RENAME COLUMN a TO b;\n' +
    'ALTER TABLE x RENAME U&"a" UESCAPE $$!$$ TO b;\n' +
    'ALTER TABLE U&"s".U&"x" UESCAPE $q$!$q$ RENAME U&"a" UESCAPE $$!$$ TO b;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
});

test('flags renames with semicolons inside dollar-quoted UESCAPE clauses', () => {
  // `;` is an allowed single-character UESCAPE value, and statement splitting
  // must not treat the semicolon inside a dollar-quoted Sconst as a delimiter.
  const sql =
    'ALTER TABLE U&"x" UESCAPE $$;$$ RENAME TO y;\n' +
    'ALTER TABLE U&"x" UESCAPE $q$;$q$ RENAME COLUMN a TO b;\n' +
    'ALTER TABLE x RENAME U&"a" UESCAPE $$;$$ TO b;\n' +
    'ALTER TABLE x RENAME U&"a" UESCAPE $q$;$q$ TO b;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 4, result.stderr);
});

test('decodes E-string escapes in UESCAPE clauses before validating them', () => {
  // PostgreSQL E-string escapes can encode the single-character UESCAPE value
  // (`!` or `;`). The decoded value must be validated so the clause is consumed
  // and the following RENAME action is still found.
  const sql =
    "ALTER TABLE U&\"x\" UESCAPE E'\\x21' RENAME TO y;\n" +
    "ALTER TABLE U&\"x\" UESCAPE E'\\041' RENAME COLUMN a TO b;\n" +
    "ALTER TABLE x RENAME U&\"a\" UESCAPE E'\\u0021' TO b;\n" +
    "ALTER TABLE x RENAME U&\"a\" UESCAPE E'\\U00000021' TO b;\n" +
    "ALTER TABLE U&\"x\" UESCAPE E'\\x3b' RENAME TO y;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 5, result.stderr);
});

test('recognizes nested U& UESCAPE, N-prefixed and newline-concatenated UESCAPE clauses', () => {
  // PostgreSQL accepts any Sconst as the UESCAPE value: a U& string constant
  // with its own UESCAPE clause, an N-prefixed constant, or adjacent literals
  // separated by a newline. Consume the whole clause so the Unicode-escaped
  // identifier stays a single token before the RENAME action.
  const sql =
    "ALTER TABLE U&\"x\" UESCAPE U&'!0021' UESCAPE '!' RENAME TO y;\n" +
    "ALTER TABLE x RENAME U&\"a\" UESCAPE U&'!0021' UESCAPE '!' TO b;\n" +
    "ALTER TABLE U&\"x\" UESCAPE N'!' RENAME TO y;\n" +
    "ALTER TABLE x RENAME U&\"a\" UESCAPE n'!' TO b;\n" +
    "ALTER TABLE U&\"x\" UESCAPE ''\n" +
    "'!' RENAME TO y;\n" +
    "ALTER TABLE x RENAME U&\"a\" UESCAPE ''\n" +
    "'!' TO b;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 6\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 7\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME TABLE\] \(line 7\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 6, result.stderr);
});

test('flags renames and drops after dollar-quoted UESCAPE clauses in code bodies', () => {
  // The dollar-quoted clause must also stay attached to the U&"..." identifier
  // token when the ALTER TABLE runs inside a DO block, EXECUTE string or
  // function body, and a bare column DROP must still be reported.
  const sql =
    'DO $do$ BEGIN ALTER TABLE U&"tbl" UESCAPE $$!$$ RENAME TO y; END $do$;\n' +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE U&\"tbl\" UESCAPE $$!$$ RENAME a TO b'; END $do$;\n" +
    'CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN ALTER TABLE U&"tbl" UESCAPE $q$!$q$ RENAME TO y; END $fn$ LANGUAGE plpgsql;\n' +
    'ALTER TABLE U&"tbl" UESCAPE $$!$$ DROP b;\n' +
    'ALTER TABLE U&"tbl" UESCAPE $$!$$ OWNER TO app;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 4\)/);
  assert.doesNotMatch(result.stderr, /\(line 5\)/);
  const findings = result.stderr.match(
    /\[(?:RENAME (?:TABLE|COLUMN|CONSTRAINT)|DROP COLUMN)\]/g
  );
  assert.equal(findings?.length, 4, result.stderr);
});

test('flags bare column drops after Unicode-escaped quoted table names', () => {
  const sql =
    'ALTER TABLE U&"x" DROP a;\n' +
    "ALTER TABLE public.U&\"x\" UESCAPE '!' DROP b;\n" +
    'ALTER TABLE U&"x" OWNER TO app;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
  assert.doesNotMatch(result.stderr, /\(line 3\)/);
  const findings = result.stderr.match(/\[DROP COLUMN\]/g) ?? [];
  assert.equal(findings.length, 2, result.stderr);
});

test('flags UESCAPE-qualified Unicode-escaped renames inside code bodies', () => {
  // Inside a DO block, function body or EXECUTE string, the code-body word
  // scanner must not consume the leading `U` of `U&"..."` before the full
  // UESCAPE clause can be recognized (KAN-2667).
  const sql =
    "DO $$ BEGIN ALTER TABLE U&\"x\" UESCAPE '!' RENAME TO y; END $$;\n" +
    "DO $$ BEGIN ALTER TABLE U&\"x\" UESCAPE '!' RENAME COLUMN a TO b; END $$;\n" +
    "CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN ALTER TABLE U&\"x\" UESCAPE '!' RENAME a TO b; END $fn$ LANGUAGE plpgsql;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE U&\"x\" UESCAPE ''!'' RENAME TO y'; END $$;\n" +
    'DO $$ BEGIN ALTER TABLE U&"x" RENAME TO y; END $$;\n' +
    "DO $$ BEGIN ALTER TABLE U&\"x\" UESCAPE '!' OWNER TO app; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.doesNotMatch(result.stderr, /\(line 6\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 5, result.stderr);
});

test('does not treat a table named rename as a rename action', () => {
  const sql =
    'ALTER TABLE rename OWNER TO app;\n' +
    'ALTER TABLE IF EXISTS rename OWNER TO app;\n' +
    'ALTER TABLE ONLY rename OWNER TO app;\n' +
    'ALTER TABLE public.rename OWNER TO app;\n' +
    'ALTER TABLE "rename" OWNER TO app;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags a column or table actually named rename exactly once', () => {
  const sql =
    'ALTER TABLE x RENAME COLUMN rename TO y;\n' + 'ALTER TABLE rename RENAME TO z;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
});

test('flags renames in commented or punctuated code bodies', () => {
  // Comments and quoted-identifier punctuation inside a DO block, function body
  // or EXECUTE string must not hide the executable rename statement.
  const sql =
    'DO $$ BEGIN ALTER TABLE x /* note */ RENAME TO y; END $$;\n' +
    'DO $$ BEGIN ALTER TABLE "my-table" RENAME TO y; END $$;\n' +
    'DO $$ BEGIN ALTER TABLE x RENAME TO y; -- trailing ;\nEND $$;\n' +
    "DO 'BEGIN ALTER TABLE x /* note */ RENAME TO y; END';\n" +
    'DO $$ BEGIN EXECUTE \'ALTER TABLE "my-table" RENAME TO y\'; END $$;\n' +
    'CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN ALTER TABLE x /* note */ RENAME TO y; END $fn$ LANGUAGE plpgsql;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/\[RENAME TABLE\]/g) ?? [];
  assert.equal(findings.length, 6, result.stderr);
});

test('flags renames around an unquoted identifier named execute in code bodies', () => {
  // Regression for KAN-2655: `execute` is only a plpgsql EXECUTE keyword at a
  // statement boundary. A table or column named execute must stay visible to
  // the rename scan instead of consuming the following RENAME/TO clause.
  const sql =
    'DO $$ BEGIN ALTER TABLE execute RENAME TO y; END $$;\n' +
    'DO $$ BEGIN ALTER TABLE x RENAME execute TO y; END $$;\n' +
    'DO $$ BEGIN ALTER TABLE execute RENAME COLUMN a TO b; END $$;\n' +
    'DO $$ BEGIN ALTER TABLE x RENAME COLUMN execute TO y; END $$;\n' +
    "DO 'BEGIN ALTER TABLE execute RENAME TO y; END';\n" +
    'CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN ALTER TABLE execute RENAME TO y; END $fn$ LANGUAGE plpgsql;\n' +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE execute RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME execute TO y'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 6\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 7\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 8\)/);
});

test('keeps detecting EXECUTE after plpgsql statement boundaries', () => {
  const sql =
    'DO $$\n' +
    'BEGIN\n' +
    "  EXECUTE 'ALTER TABLE a RENAME TO b';\n" +
    '  IF true THEN\n' +
    "    EXECUTE 'ALTER TABLE c RENAME TO d';\n" +
    '  ELSE\n' +
    "    EXECUTE 'ALTER TABLE e RENAME TO f';\n" +
    '  END IF;\n' +
    '  FOR i IN 1..2 LOOP\n' +
    "    EXECUTE 'ALTER TABLE g RENAME TO h';\n" +
    '  END LOOP;\n' +
    'END $$;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 7\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 10\)/);
});

test('keeps detecting dynamic EXECUTE in every plpgsql command context', () => {
  // Regression for KAN-2655 review: dynamic EXECUTE can run its command string
  // after RETURN QUERY, FOR ... IN, OPEN ... FOR and a statement label, not only
  // after BEGIN/THEN/ELSE/LOOP or a semicolon.
  const sql =
    'CREATE FUNCTION f() RETURNS SETOF text AS $$\n' +
    'BEGIN\n' +
    "  RETURN QUERY EXECUTE 'ALTER TABLE a RENAME TO b';\n" +
    'END $$ LANGUAGE plpgsql;\n' +
    'DO $$\n' +
    'BEGIN\n' +
    "  FOR r IN EXECUTE 'ALTER TABLE c RENAME TO d' LOOP\n" +
    '    NULL;\n' +
    '  END LOOP;\n' +
    '  OPEN "my cursor" FOR EXECUTE \'ALTER TABLE e RENAME TO f\';\n' +
    "  <<lbl>> EXECUTE 'ALTER TABLE g RENAME TO h';\n" +
    '  <<other>>\n' +
    "    EXECUTE 'ALTER TABLE i RENAME COLUMN old TO new';\n" +
    'END $$;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 7\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 10\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 11\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 13\)/);
});

test('does not flag commented or string-literal rename text inside a code body', () => {
  // A comment or a non-executed literal inside a DO block or function body is
  // data; only the code around it and EXECUTE arguments run at migration time.
  const sql =
    'DO $$ BEGIN /* ALTER TABLE x RENAME TO y; */ END $$;\n' +
    'DO $$ BEGIN -- ALTER TABLE x RENAME TO y;\nEND $$;\n' +
    "DO $$ BEGIN RAISE NOTICE 'ALTER TABLE x RENAME TO y'; END $$;\n" +
    "DO 'BEGIN /* ALTER TABLE x RENAME TO y; */ END';\n" +
    'CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN /* ALTER TABLE x RENAME TO y; */ END $fn$ LANGUAGE plpgsql;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags renames built by a dynamic EXECUTE expression', () => {
  // The command string may be wrapped in format(...) or parentheses, or built
  // from concatenated and dollar-quoted literals; all of them run at migration
  // time and must be scanned as SQL.
  const sql =
    "DO $$ BEGIN EXECUTE format('ALTER TABLE x RENAME TO y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE ('ALTER TABLE x RENAME TO y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x ' || 'RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE format($fmt$ALTER TABLE x RENAME TO y$fmt$); END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  const findings = result.stderr.match(/\[RENAME TABLE\]/g) ?? [];
  assert.equal(findings.length, 4, result.stderr);
});

test('flags renames with a keyword split across concatenated EXECUTE literals', () => {
  // PostgreSQL concatenates adjacent literals with no separator, so expression
  // syntax (`||`, parentheses, whitespace) must not inject spaces into the
  // flattened command string (KAN-2657).
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || 'ME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE ('ALTER TABLE x RENA') || ('ME TO y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE format('ALTER TABLE x RENA' || 'ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x REN' || 'AME COLUMN a TO b'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
});

test('keeps punctuation-only quoted identifiers separate in EXECUTE expressions', () => {
  // A quoted identifier supplies a run-time value even when its text has no
  // letters, digits or non-ASCII characters; it must stay opaque instead of
  // letting adjacent literals join into a false RENAME finding (KAN-2657).
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \"$\" || 'ME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \" \" || 'ME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \"+\" || 'ME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE ('ALTER TABLE x RENA') || (\"$\") || ('ME TO y'); END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags renames built by EXECUTE with every non-ASCII dollar-quote tag form', () => {
  // Regression for KAN-2659: readExecuteExpression used its own Unicode-letter
  // tag pattern, so valid PostgreSQL tags starting with a symbol, emoji,
  // combining mark or non-ASCII digit were flattened to placeholders.
  for (const [kind, tag] of NON_ASCII_TAGS) {
    const sql = `DO $$ BEGIN EXECUTE ${tag}ALTER TABLE x RENAME TO y${tag}; END $$;`;

    const result = runGuard(sql);

    assert.equal(result.status, 1, `${kind} tag: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /\[RENAME TABLE\]/, `${kind} tag`);
  }
});

test('flags renames whose EXECUTE literals carry type casts', () => {
  // A cast's type name is expression syntax, not a runtime value; it must not
  // leave a ` x ` placeholder between concatenated literals (KAN-2658).
  const sql =
    "DO $$ BEGIN EXECUTE ('ALTER TABLE x '::text) || 'RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x '::text || 'RENAME COLUMN a TO b'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || ('x'::varchar(50)) || ' RENAME CONSTRAINT old TO new'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || quote_ident('x')::text || ' RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE CAST('ALTER TABLE x ' AS text) || 'RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE CAST(('ALTER TABLE x ' || 'RENAME COLUMN a TO b') AS varchar(50)); END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME CONSTRAINT\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 6\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 6, result.stderr);
});

test('treats E and U& string literal prefixes as literal syntax in EXECUTE', () => {
  // The E prefix and U& prefix are part of the string literal token, not a
  // runtime operand. They must not inject a placeholder between adjacent
  // command-string fragments and split or misclassify the statement (KAN-2689).
  const renames =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x ' || E'RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x ' || U&'RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || E' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || u&' TO y'; END $$;";

  const renameResult = runGuard(renames);

  assert.equal(renameResult.status, 1, renameResult.stderr);
  for (let line = 1; line <= 4; line++) {
    assert.match(renameResult.stderr, new RegExp(`\\[RENAME TABLE\\] \\(line ${line}\\)`));
  }
  assert.doesNotMatch(renameResult.stderr, /\[RENAME COLUMN\]/);

  const drops =
    "DO $$ BEGIN EXECUTE 'DROP' || E' TABLE z'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'DROP' || U&' TABLE w'; END $$;";
  const dropResult = runGuard(drops);
  assert.equal(dropResult.status, 1, dropResult.stderr);
  assert.match(dropResult.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(dropResult.stderr, /\[DROP TABLE\] \(line 2\)/);

  const controls =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || e || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || u || ' TO y'; END $$;";
  const controlResult = runGuard(controls);
  assert.equal(controlResult.status, 1, controlResult.stderr);
  assert.match(controlResult.stderr, /\[RENAME COLUMN\] \(line 1\)/);
  assert.match(controlResult.stderr, /\[RENAME COLUMN\] \(line 2\)/);
});

test('treats N-prefixed string literals as literal syntax in EXECUTE and code bodies', () => {
  // PostgreSQL accepts N/n-prefixed string constants as ordinary (non-escape)
  // strings. The prefix is part of the literal token, not a runtime operand:
  // it must not inject a placeholder between adjacent EXECUTE command-string
  // fragments, and must not stop a DO/function body literal opening code
  // (KAN-2701).
  const renames =
    "DO $$ BEGIN EXECUTE N'ALTER TABLE x RENAME a' || N' TO b'; END $$;\n" +
    "DO $$ BEGIN EXECUTE n'ALTER TABLE x ' || n'RENAME TO y'; END $$;\n" +
    "DO N'BEGIN ALTER TABLE x RENAME TO y; END';\n" +
    "CREATE FUNCTION f() RETURNS void AS N'BEGIN ALTER TABLE x RENAME TO y; END' LANGUAGE plpgsql;";

  const renameResult = runGuard(renames);

  assert.equal(renameResult.status, 1, renameResult.stderr);
  assert.match(renameResult.stderr, /\[RENAME COLUMN\] \(line 1\)/);
  assert.match(renameResult.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(renameResult.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(renameResult.stderr, /\[RENAME TABLE\] \(line 4\)/);

  const drops =
    "DO $$ BEGIN EXECUTE N'DROP' || N' TABLE z'; END $$;\n" +
    "DO n'BEGIN DROP TABLE w; END';";
  const dropResult = runGuard(drops);
  assert.equal(dropResult.status, 1, dropResult.stderr);
  assert.match(dropResult.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(dropResult.stderr, /\[DROP TABLE\] \(line 2\)/);

  const clean = "DO $$ BEGIN EXECUTE N'SELECT 1' || N' FROM t'; END $$;";
  const cleanResult = runGuard(clean);
  assert.equal(cleanResult.status, 0, cleanResult.stderr);
});

test('flags renames whose EXECUTE literals carry COLLATE clauses', () => {
  // A COLLATE clause and its collation name are expression syntax, not a
  // runtime value; they must not leave a placeholder that splits the command
  // string (KAN-2663).
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE' COLLATE \"C\" || ' x RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE \"C\" || ' TO b'; END $$;\n" +
    "DO $$ BEGIN EXECUTE ('ALTER TABLE x RENAME' COLLATE pg_catalog.\"C\") || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE \"My\"\"Collation\" || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE ('ALTER TABLE x RENAME' COLLATE \"S\" . \"C\") || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || quote_ident('x') COLLATE \"C\" || ' RENAME TO y'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 6\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 6, result.stderr);
});

test('handles qualified, multi-word, array and quoted EXECUTE cast types', () => {
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || (x::pg_catalog.text) || ' RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || ('x'::character varying(50)[]) || ' RENAME COLUMN a TO b'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || (x::timestamp with time zone) || ' RENAME CONSTRAINT old TO new'; END $$;\n" +
    "DO $$\n  BEGIN\n    EXECUTE ('ALTER TABLE x '::\"MyType\")\n      || 'RENAME TO y';\n  END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME CONSTRAINT\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 7\)/);
});

test('does not treat clean EXECUTE cast expressions as destructive', () => {
  const sql =
    "DO $$ BEGIN EXECUTE ('SELECT 1'::text); END $$;\n" +
    "DO $$ BEGIN EXECUTE CAST('SELECT 1' AS text); END $$;";
  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('does not treat clean EXECUTE COLLATE expressions as destructive', () => {
  const sql =
    "DO $$ BEGIN EXECUTE 'SELECT 1' COLLATE \"C\"; END $$;\n" +
    "DO $$ BEGIN EXECUTE ('SELECT 1' COLLATE pg_catalog.\"C\"); END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags renames whose EXECUTE literals carry Unicode-escaped COLLATE names', () => {
  // PostgreSQL parses `U&"C"` (with optional `UESCAPE '...'`) as a quoted
  // identifier, optionally schema-qualified. It is still a collation name, not
  // a runtime value, so it must not split the concatenated command string
  // (KAN-2666). Note: keywords split across adjacent literals (`RENA` || `ME`)
  // also depend on KAN-2657's concatenation flattening.
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE pg_catalog.U&\"C\" || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE U&\"C\" || ' TO b'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE u&\"C\" || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE \"pg_catalog\".U&\"C\" || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"My\"\"Collation\" || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" UESCAPE '!' || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE pg_catalog.U&\"C\" UESCAPE '!' || ' TO y'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  for (const line of [1, 2, 4, 5, 6, 7, 8]) {
    assert.match(result.stderr, new RegExp(`\\[RENAME TABLE\\] \\(line ${line}\\)`));
  }
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 8, result.stderr);
});

test('recognizes dollar-quoted UESCAPE clauses on Unicode-escaped COLLATE names', () => {
  // Any PostgreSQL Sconst is a valid UESCAPE value, including dollar-quoted
  // `$$!$$` and `$q$!$q$` forms; consume the whole clause so it does not split
  // the flattened EXECUTE command string.
  const sql =
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" UESCAPE $$!$$ || ' TO y'; END $do$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE pg_catalog.U&\"C\" UESCAPE $q$!$q$ || ' TO b'; END $$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE \"pg_catalog\".U&\"C\" UESCAPE $$!$$ || ' TO y'; END $do$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\] \(line 1\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
});

test('recognizes E-string escaped UESCAPE clauses on Unicode-escaped COLLATE names', () => {
  // PostgreSQL decodes E-string escapes before validating the UESCAPE value as
  // a single character. Hex, octal and Unicode escapes that decode to `!` must
  // consume the clause so split EXECUTE renames stay visible (KAN-2693 review).
  const sql =
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" UESCAPE E'\\x21' || ' TO y'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE pg_catalog.U&\"C\" UESCAPE E'\\x21' || ' TO b'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE \"pg_catalog\".U&\"C\" UESCAPE E'\\041' || ' TO y'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE U&\"C\" UESCAPE E'\\041' || ' TO b'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" UESCAPE E'\\u0021' || ' TO y'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE U&\"C\" UESCAPE E'\\u0021' || ' TO b'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" UESCAPE E'\\U00000021' || ' TO y'; END $do$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  for (const line of [1, 3, 5, 7]) {
    assert.match(result.stderr, new RegExp(`\\[RENAME TABLE\\] \\(line ${line}\\)`));
  }
  for (const line of [2, 4, 6]) {
    assert.match(result.stderr, new RegExp(`\\[RENAME COLUMN\\] \\(line ${line}\\)`));
  }
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 7, result.stderr);
});

test('does not treat clean Unicode-escaped EXECUTE COLLATE expressions as destructive', () => {
  const sql =
    "DO $$ BEGIN EXECUTE 'SELECT 1' COLLATE U&\"C\"; END $$;\n" +
    "DO $$ BEGIN EXECUTE ('SELECT 1' COLLATE pg_catalog.U&\"C\"); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'SELECT 1' COLLATE U&\"C\" UESCAPE '!'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags renames whose COLLATE UESCAPE clause is dollar-quoted', () => {
  // PostgreSQL accepts dollar-quoted Sconst values after UESCAPE. The clause is
  // part of the U&"..." collation name, not a runtime operand between adjacent
  // EXECUTE literals (KAN-2702).
  const sql =
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" UESCAPE $$!$$ || ' TO y'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE U&\"C\" UESCAPE $q$!$q$ || ' TO b'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE pg_catalog.U&\"C\" UESCAPE $q$;$q$ || ' TO y'; END $do$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 3, result.stderr);
});

test('does not treat clean dollar-quoted COLLATE UESCAPE expressions as destructive', () => {
  const sql =
    "DO $do$ BEGIN EXECUTE 'SELECT 1' COLLATE U&\"C\" UESCAPE $$!$$; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE ('SELECT 1' COLLATE pg_catalog.U&\"C\" UESCAPE $q$!$q$); END $do$;";

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('treats execute as a column identifier in OPEN and FOR loop queries', () => {
  // Regression for KAN-2661: a column named execute after IN is a predicate
  // operand, not the plpgsql EXECUTE keyword. The query literal is data, and a
  // FOR loop body's real rename must stay visible to the rename scan.
  const openQuery =
    "DO $$ BEGIN OPEN c FOR SELECT * FROM t WHERE a IN execute AND b = 'ALTER TABLE x RENAME TO y'; END $$;";
  const openResult = runGuard(openQuery);
  assert.equal(openResult.status, 0, openResult.stderr);

  const forQuery =
    "DO $$\nBEGIN\n  FOR r IN SELECT * FROM t WHERE a IN execute AND b = 'ALTER TABLE x RENAME TO y' LOOP\n    ALTER TABLE victim RENAME TO renamed;\n  END LOOP;\nEND $$;";
  const forResult = runGuard(forQuery);
  assert.equal(forResult.status, 1, forResult.stderr);
  assert.match(forResult.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.doesNotMatch(forResult.stderr, /\(line 3\)/);

  const safeForQuery =
    'DO $$ BEGIN FOR r IN SELECT * FROM t WHERE a IN execute LOOP NULL; END LOOP; END $$;';
  const safeForResult = runGuard(safeForQuery);
  assert.equal(safeForResult.status, 0, safeForResult.stderr);
});

test('keeps detecting dynamic EXECUTE for cursors named scroll or no', () => {
  // Regression: SCROLL and NO can be cursor names, so they must not be consumed
  // as scroll options when they immediately follow OPEN.
  for (const statement of [
    "OPEN scroll FOR EXECUTE 'ALTER TABLE e RENAME TO f';",
    "OPEN no SCROLL FOR EXECUTE 'ALTER TABLE e RENAME TO f';",
    "OPEN scroll NO SCROLL FOR EXECUTE 'ALTER TABLE e RENAME TO f';",
    "OPEN no NO SCROLL FOR EXECUTE 'ALTER TABLE e RENAME TO f';",
    "OPEN c NO SCROLL FOR EXECUTE 'ALTER TABLE e RENAME TO f';",
    "OPEN c SCROLL FOR EXECUTE 'ALTER TABLE e RENAME TO f';",
  ]) {
    const result = runGuard(`DO $$ BEGIN ${statement} END $$;`);
    assert.equal(result.status, 1, `${statement}\n${result.stderr}`);
    assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/, statement);
  }
});

test('does not treat execute identifiers in query expressions as dynamic EXECUTE', () => {
  const sql =
    "DO $$ BEGIN OPEN c FOR SELECT execute FROM t WHERE b = 'ALTER TABLE x RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN FOR r IN SELECT a FROM t WHERE execute = 'ALTER TABLE x RENAME TO y' LOOP NULL; END LOOP; END $$;\n" +
    "DO $$ BEGIN PERFORM execute FROM t WHERE b = 'ALTER TABLE x RENAME TO y'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('treats execute as an identifier in SQL CASE THEN and ELSE results', () => {
  // Regression for KAN-2665: THEN/ELSE inside a SQL CASE expression are not
  // plpgsql statement boundaries. A column named execute is an identifier, so
  // the query's string literal is data and a FOR loop body rename stays
  // visible.
  const perform =
    "DO $$ BEGIN PERFORM CASE WHEN x THEN execute ELSE 'ALTER TABLE x RENAME TO y' END FROM t; END $$;";
  const performResult = runGuard(perform);
  assert.equal(performResult.status, 0, performResult.stderr);

  const loop =
    'DO $$\n' +
    'BEGIN\n' +
    '  FOR r IN SELECT CASE WHEN x THEN execute ELSE 0 END FROM t LOOP\n' +
    '    ALTER TABLE victim RENAME TO renamed;\n' +
    '  END LOOP;\n' +
    'END $$;';
  const loopResult = runGuard(loop);
  assert.equal(loopResult.status, 1, loopResult.stderr);
  assert.match(loopResult.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.doesNotMatch(loopResult.stderr, /\(line 3\)/);

  const elseBranch =
    "DO $$ BEGIN PERFORM CASE WHEN x THEN 0 ELSE execute END FROM t WHERE b = 'ALTER TABLE x RENAME TO y'; END $$;";
  const elseResult = runGuard(elseBranch);
  assert.equal(elseResult.status, 0, elseResult.stderr);

  const nested =
    'DO $$ BEGIN PERFORM CASE WHEN x THEN CASE WHEN y THEN execute ELSE 0 END ELSE 1 END FROM t; END $$;';
  const nestedResult = runGuard(nested);
  assert.equal(nestedResult.status, 0, nestedResult.stderr);
});

test('treats qualified and expression-wrapped execute in SQL CASE results as identifiers', () => {
  // Regression for KAN-2665 review: an execute column is still in a SQL CASE
  // result position when it is qualified, wrapped in an expression or used
  // repeatedly; only the tokens before THEN/ELSE matter, not adjacency.
  const sql =
    "DO $$ BEGIN PERFORM CASE WHEN x THEN t.execute ELSE 'ALTER TABLE x RENAME TO y' END FROM t; END $$;\n" +
    "DO $$ BEGIN PERFORM CASE WHEN x THEN coalesce(execute, 0) ELSE 'ALTER TABLE x RENAME TO y' END FROM t; END $$;\n" +
    "DO $$ BEGIN PERFORM CASE WHEN x THEN execute + execute ELSE 'ALTER TABLE x RENAME TO y' END FROM t; END $$;\n" +
    "DO $$ BEGIN PERFORM CASE WHEN x THEN s.t.execute ELSE 'ALTER TABLE x RENAME TO y' END FROM t; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flushes a pending EXECUTE operand before a directly adjacent format call', () => {
  // A quoted identifier or variable directly before format(...) (with no
  // whitespace) must still flush its placeholder so it stays separate from the
  // format string (KAN-2657 review).
  const clean =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \"$\"||format('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE ('ALTER TABLE x RENA') || (\"$\")||format('ME TO %I', 'y'); END $$;";
  const cleanResult = runGuard(clean);
  assert.equal(cleanResult.status, 0, cleanResult.stderr);
  assert.match(cleanResult.stdout, /no destructive statements found/);

  const splitRename =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \"$\" || format('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x' || t||format('RENAME TO %I', y); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA'||pg_catalog.format('ME TO %I', 'y'); END $$;";
  const renameResult = runGuard(splitRename);
  assert.equal(renameResult.status, 1, renameResult.stderr);
  assert.match(renameResult.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(renameResult.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.doesNotMatch(renameResult.stderr, /\[RENAME TABLE\] \(line 1\)/);
});

test('recognizes quoted schema and function qualifiers on format calls', () => {
  // A quoted schema or function-name segment is call syntax, not a run-time
  // operand: it must not inject a placeholder that hides a keyword split across
  // the surrounding literals (KAN-2657 review).
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \"pg_catalog\".format('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA'||\"pg_catalog\".format('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || pg_catalog.\"format\"('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \"pg_catalog\" . format('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \"pg\"\"catalog\".\"format\"('ME TO %I', 'y'); END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  for (let line = 1; line <= 5; line++) {
    assert.match(result.stderr, new RegExp(`\\[RENAME TABLE\\] \\(line ${line}\\)`));
  }
});

test('keeps detecting dynamic EXECUTE in plpgsql command contexts', () => {
  // Valid dynamic-command forms still find the executed rename, while
  // unquoted identifiers named execute stay visible to the rename scan.
  const sql =
    'CREATE FUNCTION f() RETURNS SETOF text AS $$\n' +
    'BEGIN\n' +
    "  RETURN QUERY EXECUTE 'ALTER TABLE a RENAME TO b';\n" +
    'END $$ LANGUAGE plpgsql;\n' +
    'DO $$\n' +
    'BEGIN\n' +
    "  FOR r IN EXECUTE 'ALTER TABLE c RENAME TO d' LOOP\n" +
    '    NULL;\n' +
    '  END LOOP;\n' +
    "  OPEN c FOR EXECUTE 'ALTER TABLE e RENAME TO f';\n" +
    "  <<lbl>> EXECUTE 'ALTER TABLE g RENAME TO h';\n" +
    '  ALTER TABLE execute RENAME TO y;\n' +
    'END $$;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 7\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 10\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 11\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 12\)/);
});

test('keeps a FOR loop body rename visible behind qualified and wrapped CASE identifiers', () => {
  const sql =
    'DO $$\n' +
    'BEGIN\n' +
    '  FOR r IN SELECT CASE WHEN x THEN t.execute ELSE 0 END FROM t LOOP\n' +
    '    ALTER TABLE victim RENAME TO renamed;\n' +
    '  END LOOP;\n' +
    'END $$;\n' +
    'DO $$\n' +
    'BEGIN\n' +
    '  FOR r IN SELECT CASE WHEN x THEN coalesce(execute, 0) ELSE 0 END FROM t LOOP\n' +
    '    ALTER TABLE victim RENAME TO renamed;\n' +
    '  END LOOP;\n' +
    'END $$;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 10\)/);
  assert.doesNotMatch(result.stderr, /\(line 3\)/);
  assert.doesNotMatch(result.stderr, /\(line 9\)/);
});

test('keeps detecting dynamic EXECUTE in plpgsql IF and CASE statement branches', () => {
  const sql =
    "DO $$ BEGIN IF x THEN EXECUTE 'ALTER TABLE a RENAME TO b'; END IF; END $$;\n" +
    "DO $$ BEGIN IF x THEN NULL; ELSE EXECUTE 'ALTER TABLE c RENAME TO d'; END IF; END $$;\n" +
    "DO $$ BEGIN CASE WHEN x THEN EXECUTE 'ALTER TABLE e RENAME TO f'; ELSE NULL; END CASE; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
});

test('flags renames built by EXECUTE format with non-ASCII dollar-quote tags containing commas', () => {
  // Regression for KAN-2662: skipQuotedOrComment used its own Unicode-letter
  // tag pattern, so splitArgumentSpans split a format() argument at a comma
  // inside a symbol-tag literal and only scanned the truncated first span.
  for (const [kind, tag] of NON_ASCII_TAGS) {
    const sql = `DO $$ BEGIN EXECUTE format(${tag}SELECT 1, 2; ALTER TABLE x RENAME TO y${tag}); END $$;`;

    const result = runGuard(sql);

    assert.equal(result.status, 1, `${kind} tag: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /\[RENAME TABLE\]/, `${kind} tag`);
  }
});

test('flags renames whose table name comes from a function call or subquery', () => {
  // A function call or scalar subquery supplies the relation name at run time.
  // Its arguments are values, so the call must flatten to one identifier token
  // instead of leaving the argument literal where the relation head is parsed.
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || quote_ident('x') || ' RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || quote_ident('x') || ' RENAME COLUMN a TO b'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || quote_ident('x') || ' RENAME CONSTRAINT old TO new'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || format('%I', t) || ' RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || lower('X') || ' RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || (SELECT 'x') || ' RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || format('ALTER TABLE ' || '%I' || ' RENAME TO y', t); END $$;\n" +
    // Controls: a plain variable and a concatenated literal already yielded a
    // single relation token and must keep working.
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || t || ' RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || 'x' || ' RENAME TO y'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME CONSTRAINT\] \(line 3\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 9, result.stderr);
});

test('does not flag EXECUTE parameters, INTO targets or RAISE messages', () => {
  const sql =
    "DO $$ BEGIN EXECUTE format('SELECT %I', 't') USING 'ALTER TABLE x RENAME TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE format('SELECT %I', 't') INTO rec; END $$;\n" +
    "DO $$ BEGIN RAISE NOTICE format('ALTER TABLE x RENAME TO y'); END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('does not consume a loop body after FOR ... IN EXECUTE', () => {
  // Regression for KAN-2660: the FOR ... IN EXECUTE header ends at its LOOP
  // keyword, so a static rename as the first statement of the loop body must
  // stay visible to the guard.
  const sql =
    'DO $$\n' +
    'BEGIN\n' +
    "  FOR r IN EXECUTE 'SELECT 1' LOOP\n" +
    '    ALTER TABLE x RENAME TO y;\n' +
    '  END LOOP;\n' +
    'END $$;\n' +
    'CREATE FUNCTION f() RETURNS void AS $$\n' +
    'BEGIN\n' +
    "  FOR r IN EXECUTE 'SELECT 1' LOOP\n" +
    '    ALTER TABLE x RENAME COLUMN a TO b;\n' +
    '  END LOOP;\n' +
    'END $$ LANGUAGE plpgsql;\n' +
    "DO $$ BEGIN FOR r IN EXECUTE 'ALTER TABLE a RENAME TO b' LOOP NULL; END LOOP; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 10\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 13\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN)\]/g) ?? [];
  assert.equal(findings.length, 3, result.stderr);
});

test('reports an E-string body escape on its original line', () => {
  // `\n` in an E-string decodes to a newline without moving the source line, so
  // a one-line body must still report line 1 and quote the statement text. The
  // function AS E'...' form has the same mapping.
  const sql =
    "DO E'BEGIN\\nALTER TABLE x RENAME TO y; END';\n" +
    "CREATE FUNCTION f() RETURNS void AS E'BEGIN\\nALTER TABLE x RENAME TO y; END' LANGUAGE plpgsql;";

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /\[RENAME TABLE\] \(line 1\): DO E'BEGIN\\nALTER TABLE x RENAME TO y; END';/
  );
  assert.match(
    result.stderr,
    /\[RENAME TABLE\] \(line 2\): CREATE FUNCTION f\(\) RETURNS void AS E'BEGIN\\nALTER TABLE x RENAME TO y; END' LANGUAGE plpgsql;/
  );
});

test('maps an E-string body finding to the original multi-line source', () => {
  const sql = "DO E'BEGIN\n  ALTER TABLE x RENAME TO y;\nEND';";

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\): ALTER TABLE x RENAME TO y;/);
});

test('detects rename keywords split across lines', () => {
  const sql =
    'ALTER TABLE "X" RENAME\nCOLUMN "a" TO "b";\n' +
    'ALTER TABLE "Y"\n  RENAME\n  TO "Z";\n' +
    'ALTER TABLE "T" RENAME\nCONSTRAINT "old" TO "new";';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME CONSTRAINT\] \(line 6\)/);
});

test('ignores RENAME keywords in comments and string literals', () => {
  const sql =
    '-- ALTER TABLE "X" RENAME COLUMN "a" TO "b"\n' +
    '/* ALTER TABLE "Y" RENAME TO "Z" */\n' +
    'ALTER TABLE "X" ALTER COLUMN "label" SET DEFAULT \'RENAME TO\';\n' +
    'COMMENT ON TABLE "X" IS $$RENAME COLUMN "a" TO "b"$$;\n' +
    'ALTER TABLE "X" ADD COLUMN "note" TEXT DEFAULT \'RENAME CONSTRAINT\';\n' +
    'ALTER TABLE "X" ADD COLUMN "safe" TEXT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('does not flag renames of objects that keep table data', () => {
  // ALTER INDEX / ALTER TYPE RENAME VALUE are not table/column/constraint
  // renames; only ALTER TABLE in-place renames are destructive.
  const sql =
    'ALTER INDEX "x_idx" RENAME TO "y_idx";\n' +
    `ALTER TYPE "SubscriptionTier" RENAME VALUE 'STANDARD' TO 'STARTER';\n` +
    'ALTER TABLE "X" RENAME ATTRIBUTE "a" TO "b";';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('does not treat a column named rename as a rename action', () => {
  const result = runGuard(
    'ALTER TABLE "X" ADD COLUMN rename TEXT;\n' + 'ALTER TABLE "X" ADD COLUMN "rename" TEXT;'
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('still blocks renames run from a DO block or string code body', () => {
  const sql =
    'DO $$ BEGIN ALTER TABLE "X" RENAME COLUMN "a" TO "b"; END $$;\n' +
    'DO \'BEGIN ALTER TABLE "Y" RENAME TO "Z"; END\';\n' +
    'DO $$ BEGIN EXECUTE \'ALTER TABLE "T" RENAME CONSTRAINT "old" TO "new"\'; END $$;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME CONSTRAINT\] \(line 3\)/);
});

test('ALLOW_DESTRUCTIVE_SCHEMA=true overrides rename findings', () => {
  const result = runGuard('ALTER TABLE "X" RENAME COLUMN "a" TO "b";', {
    ALLOW_DESTRUCTIVE_SCHEMA: 'true',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /overriding/);
});

test('flags unquoted keyword-named columns in bare DROP operations', () => {
  // These are unreserved words: PostgreSQL accepts them as column names, so
  // `ALTER TABLE "T" DROP type` is a column drop, not a `DROP TYPE` statement.
  for (const name of [
    'type',
    'value',
    'identity',
    'role',
    'language',
    'event',
    'access',
    'server',
    'policy',
    'rule',
    'domain',
    'schema',
  ]) {
    const result = runGuard(`ALTER TABLE "T" DROP ${name};`);
    assert.equal(result.status, 1, `${name}: ${result.stderr}`);
    assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/, name);
  }
});

test('flags unquoted keyword-named columns in bare ADD and ALTER operations', () => {
  const sql =
    'ALTER TABLE "T" ADD type TEXT NOT NULL;\n' +
    'ALTER TABLE "T" ADD value TEXT NOT NULL;\n' +
    'ALTER TABLE "T" ADD identity TEXT NOT NULL;\n' +
    'ALTER TABLE "T" ALTER type SET NOT NULL;\n' +
    'ALTER TABLE "T" ALTER value SET NOT NULL;\n' +
    'ALTER TABLE "T" ALTER identity SET NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.equal((result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? []).length, 3, result.stderr);
  assert.equal((result.stderr.match(/ALTER COLUMN SET NOT NULL/g) ?? []).length, 3, result.stderr);
});

test('matches bare column operations case-insensitively', () => {
  const result = runGuard('alter table "T" drop type, add value TEXT NOT NULL, alter identity SET NOT NULL;');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.match(result.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
  assert.match(result.stderr, /ALTER COLUMN SET NOT NULL/);
});

test('standalone object statements and ALTER COLUMN DROP subactions stay clean', () => {
  const sql =
    'DROP ROLE r;\n' +
    'DROP POLICY p ON "T";\n' +
    'DROP LANGUAGE l;\n' +
    "ALTER TYPE \"T\" ADD VALUE 'x';\n" +
    'ALTER TYPE "T" ADD ATTRIBUTE a TEXT;\n' +
    'ALTER TABLE "T" ALTER COLUMN "c" DROP NOT NULL;\n' +
    'ALTER TABLE "T" ALTER COLUMN "c" DROP DEFAULT;\n' +
    'ALTER TABLE "T" ALTER COLUMN "c" DROP EXPRESSION;\n' +
    'ALTER TABLE "T" ALTER COLUMN "c" DROP IDENTITY;\n' +
    'ALTER TABLE "T" ALTER COLUMN unquoted DROP NOT NULL;\n' +
    'ALTER TABLE "T" ALTER unquoted DROP DEFAULT;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('recognizes Unicode-escaped quoted schema and function qualifiers on format calls', () => {
  // PostgreSQL also accepts U&"..." (with an optional UESCAPE clause) for
  // schema and function names. Treat the whole qualified call as call syntax so
  // the qualifier does not inject a placeholder between split keywords.
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || U&\"pg_catalog\".format('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA'||u&\"pg_catalog\".format('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || pg_catalog.U&\"format\"('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || \"pg_catalog\".U&\"format\"('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || pg_catalog.U&\"form\\0061t\"('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || pg_catalog.U&\"form!0061t\" UESCAPE '!'('ME TO %I', 'y'); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || U&\"pg_catalog\".format(' TO %I', 'y'); END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  for (let line = 1; line <= 7; line++) {
    assert.match(result.stderr, new RegExp(`\\[RENAME TABLE\\] \\(line ${line}\\)`));
  }
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\]/);
});

test('recognizes nested U& UESCAPE, N-prefixed and newline-concatenated UESCAPE clauses on format qualifiers', () => {
  // PostgreSQL accepts any Sconst as the UESCAPE value: a U& string constant
  // with its own UESCAPE clause, an N-prefixed constant, or adjacent literals
  // separated by a newline. Consume the whole clause so the Unicode-escaped
  // qualifier remains call syntax on both function and schema qualifiers.
  const sql =
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENA' || pg_catalog.U&\"form!0061t\" UESCAPE U&'!0021' UESCAPE '!'('ME TO %I', 'y'); END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENA' || U&\"pg!005f_catalog\" UESCAPE U&'!0021' UESCAPE '!'.format('ME TO %I', 'y'); END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || pg_catalog.U&\"form!0061t\" UESCAPE N'!'(' TO %I', 'y'); END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || U&\"pg!005f_catalog\" UESCAPE N'!'.format(' TO %I', 'y'); END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENA' || pg_catalog.U&\"form!0061t\" UESCAPE ''\n" +
    "'!'('ME TO %I', 'y'); END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENA' || U&\"pg!005f_catalog\" UESCAPE ''\n" +
    "'!'.format('ME TO %I', 'y'); END $do$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  for (const line of [1, 2, 3, 4, 5, 7]) {
    assert.match(result.stderr, new RegExp(`\\[RENAME TABLE\\] \\(line ${line}\\)`));
  }
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\]/);
});

test('recognizes dollar-quoted UESCAPE clauses on Unicode-escaped format qualifiers', () => {
  // PostgreSQL accepts any Sconst as the UESCAPE value, including dollar-quoted
  // strings (`$$!$$` and `$q$!$q$`). Consume the whole clause on both function
  // and schema qualifiers so the qualifier stays call syntax. The outer DO
  // bodies use a distinct tag wherever the inner literal uses `$$`.
  const sql =
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENA' || pg_catalog.U&\"form!0061t\" UESCAPE $$!$$('ME TO %I', 'y'); END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || pg_catalog.U&\"format\" UESCAPE $$!$$(' TO %I', 'y'); END $do$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || pg_catalog.U&\"form!0061t\" UESCAPE $q$!$q$('ME TO %I', 'y'); END $$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENA' || U&\"pg!005f_catalog\" UESCAPE $$!$$.format('ME TO %I', 'y'); END $do$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENA' || U&\"pg_catalog\" UESCAPE $q$!$q$.format('ME TO %I', 'y'); END $$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || U&\"pg_catalog\" UESCAPE $$!$$.format(' TO %I', 'y'); END $do$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  for (let line = 1; line <= 6; line++) {
    assert.match(result.stderr, new RegExp(`\\[RENAME TABLE\\] \\(line ${line}\\)`));
  }
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\]/);
});

test('does not treat a dollar-quoted literal ending in UESCAPE as an inner clause', () => {
  const sql =
    'SELECT $$note UESCAPE$$;\n' +
    'ALTER TABLE x RENAME TO y;\n' +
    'DROP TABLE z;\n' +
    'SELECT $q$note UESCAPE$q$;\n' +
    'ALTER TABLE x RENAME TO y;\n' +
    'DROP TABLE z;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 6\)/);
});

test('maps split EXECUTE keywords across expression whitespace to the source line', () => {
  const sql =
    "DO $$\n" +
    "BEGIN\n" +
    "  EXECUTE 'ALTER TABLE x RENA'   ||\n" +
    "    'ME TO y';\n" +
    "END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\]/);
});

test('blocks DROP and RENAME statements split across U& literals with UESCAPE clauses', () => {
  // Regression for KAN-2690: a U&'...' literal and its optional UESCAPE '...'
  // clause are literal syntax, not run-time operands. Flattening must not leave
  // a placeholder between literal fragments that hides DROP TABLE or turns
  // RENAME TABLE into RENAME COLUMN.
  const sql =
    `DO $$ BEGIN EXECUTE 'DROP' || U&' TAB' UESCAPE '!' || 'LE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'DROP' || u&' TAB' uescape '!' || 'LE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'DROP' || U&' TAB' UESCAPE E'!' || 'LE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'DROP' || U&' TAB' /* comment */ UESCAPE '!' || 'LE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || U&' TO y' UESCAPE '!'; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  const tables = result.stderr.match(/\[DROP TABLE\]/g) ?? [];
  const renames = result.stderr.match(/\[RENAME TABLE\]/g) ?? [];
  assert.equal(tables.length, 4, result.stderr);
  assert.equal(renames.length, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\]/);
});

test('blocks split statements with dollar-quoted UESCAPE escape strings', () => {
  // Regression for the KAN-2690 review: PostgreSQL accepts dollar-quoted
  // string literals after UESCAPE (`UESCAPE $$!$$`, `UESCAPE $q$!$q$`). They
  // are part of the U&'...' literal syntax, not runtime operands, so they must
  // not leave a placeholder between adjacent command-string fragments.
  const sql =
    `DO $do$ BEGIN EXECUTE 'DROP' || U&' TAB' UESCAPE $$!$$ || 'LE z'; END $do$;\n` +
    `DO $$ BEGIN EXECUTE 'DROP' || U&' TAB' UESCAPE $q$!$q$ || 'LE z'; END $$;\n` +
    `DO $do$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || U&' TO y' UESCAPE $q$!$q$; END $do$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  const tables = result.stderr.match(/\[DROP TABLE\]/g) ?? [];
  const renames = result.stderr.match(/\[RENAME TABLE\]/g) ?? [];
  assert.equal(tables.length, 2, result.stderr);
  assert.equal(renames.length, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\]/);
});

test('does not treat clean dollar-quoted UESCAPE clauses as destructive', () => {
  const sql =
    `DO $do$ BEGIN EXECUTE 'SELECT 1' || U&' AS t' UESCAPE $$!$$; END $do$;\n` +
    `DO $$ BEGIN EXECUTE 'SELECT ' || u&'1' uescape $q$!$q$; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('does not treat clean U& EXECUTE literals and UESCAPE clauses as destructive', () => {
  const sql =
    `DO $$ BEGIN EXECUTE 'SELECT 1' || U&' AS t' UESCAPE '!'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'SELECT ' || u&'1' uescape '!'; END $$;\n` +
    `DO $$ BEGIN EXECUTE 'SELECT ' || u || ' FROM t'; END $$;`;

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('decodes Unicode escapes in U& string literals that hide destructive keywords', () => {
  // Regression for KAN-2694: PostgreSQL decodes `\0044` (and `!0044` with
  // UESCAPE) to `D`, so the guard must scan the decoded command text.
  const sql =
    `DO $$ BEGIN EXECUTE U&'\\0044ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE U&'!0044ROP TABLE z' UESCAPE '!'; END $$;\n` +
    `DO U&'\\0044ROP TABLE z';\n` +
    `CREATE FUNCTION f() RETURNS void AS U&'BEGIN \\0044ROP TABLE z; END' LANGUAGE plpgsql;`;
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 4\)/);
});

test('decodes U& escapes in EXECUTE renames, six-digit escapes, and E-string UESCAPE', () => {
  const sql =
    `DO $do$ BEGIN EXECUTE u&'\\+000041LTER TABLE x \\0052ENAME TO y'; END $do$;\n` +
    `DO $do$ BEGIN EXECUTE U&'!0041LTER TABLE x !0052ENAME TO y' UESCAPE E'!'; END $do$;\n` +
    `DO $do$ BEGIN EXECUTE U&'!0041LTER TABLE x !0044ROP COLUMN c' UESCAPE $$!$$; END $do$;\n` +
    `DO U&'BEGIN ALTER TABLE x !0052ENAME TO y; END' UESCAPE '!';`;
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
});

test('decodes U& escapes before the NOT NULL clause check', () => {
  const sql =
    `DO U&'BEGIN ALTER TABLE x ADD COLUMN c TEXT NOT NULL; END';\n` +
    `DO $do$ BEGIN EXECUTE U&'!0041LTER TABLE x ADD COLUMN c TEXT NOT NULL' UESCAPE '!'; END $do$;`;
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  assert.equal((result.stderr.match(/ADD COLUMN NOT NULL \(no DEFAULT\)/g) ?? []).length, 2);
});

test('maps U& escaped body findings to their original source line', () => {
  const sql = "DO U&'BEGIN\n  ALTER TABLE x \\0052ENAME TO y;\nEND';";
  const result = runGuard(sql);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
});

test('does not over-decode U& literals with doubled escapes or a custom UESCAPE', () => {
  const sql =
    `DO $$ BEGIN EXECUTE U&'\\\\0044ROP TABLE z'; END $$;\n` +
    `DO $$ BEGIN EXECUTE U&'\\0044ROP TABLE z' UESCAPE '!'; END $$;\n` +
    `DO $$ BEGIN EXECUTE '\\0044ROP TABLE z'; END $$;\n` +
    `ALTER TABLE x ALTER COLUMN c SET DEFAULT U&'\\0044ROP TABLE z';`;
  const result = runGuard(sql);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('recognizes N-prefixed UESCAPE clauses on Unicode-escaped COLLATE names', () => {
  // PostgreSQL accepts N'...'/n'...' national character string literals as
  // SCONSTs equivalent to plain single-quoted strings, so a split EXECUTE
  // rename with an N-prefixed UESCAPE must still be flagged (KAN-2699).
  const sql =
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" UESCAPE N'!' || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE pg_catalog.U&\"C\" UESCAPE N'!' || ' TO b'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE \"pg_catalog\".U&\"C\" UESCAPE n'!' || ' TO y'; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME a' COLLATE U&\"C\" UESCAPE N'!' || ' TO b'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 4, result.stderr);
});

test('flags semicolon-valued dollar-quoted UESCAPE renames in code bodies', () => {
  // The dollar-quoted UESCAPE semicolon must not split DO blocks, function
  // bodies or flattened EXECUTE command strings before the RENAME action.
  const sql =
    'DO $do$ BEGIN ALTER TABLE U&"x" UESCAPE $$;$$ RENAME TO y; END $do$;\n' +
    'DO $do$ BEGIN ALTER TABLE U&"x" UESCAPE $q$;$q$ RENAME COLUMN a TO b; END $do$;\n' +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE U&\"x\" UESCAPE $$;$$ RENAME COLUMN a TO b'; END $do$;\n" +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE U&\"x\" UESCAPE $q$;$q$ RENAME TO y'; END $do$;\n" +
    'CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN ALTER TABLE U&"x" UESCAPE $$;$$ RENAME TO y; END $fn$ LANGUAGE plpgsql;\n' +
    'ALTER TABLE U&"x" UESCAPE $$;$$ OWNER TO app;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.doesNotMatch(result.stderr, /\(line 6\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 5, result.stderr);
});

test('flags renames after Unicode-escaped identifiers with dollar-quoted UESCAPE', () => {
  // KAN-2698: UESCAPE takes any PostgreSQL Sconst, including dollar-quoted
  // strings. The dollar-quoted clause belongs to the U&"..." identifier token,
  // so consuming it must not stop tokenAt/masking from seeing the action.
  const sql =
    'ALTER TABLE U&"x" UESCAPE $$!$$ RENAME TO y;\n' +
    'ALTER TABLE U&"x" UESCAPE $$!$$ RENAME COLUMN a TO b;\n' +
    'ALTER TABLE U&"x" UESCAPE $$!$$ RENAME a TO b;\n' +
    'ALTER TABLE public.U&"x" UESCAPE $q$!$q$ RENAME TO y;\n' +
    'DO $do$ BEGIN ALTER TABLE U&"x" UESCAPE $$!$$ RENAME TO y; END $do$;\n' +
    "DO $do$ BEGIN EXECUTE 'ALTER TABLE U&\"x\" UESCAPE $$!$$ RENAME COLUMN a TO b'; END $do$;\n" +
    'CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN ALTER TABLE U&"x" UESCAPE $esc$!$esc$ RENAME TO y; END $fn$ LANGUAGE plpgsql;\n' +
    'ALTER TABLE U&"x" UESCAPE $$!$$ DROP a;\n' +
    'ALTER TABLE U&"x" UESCAPE $$!$$ OWNER TO app;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 6\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 7\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 8\)/);
  assert.doesNotMatch(result.stderr, /\(line 9\)/);
  const findings = result.stderr.match(
    /\[(?:RENAME (?:TABLE|COLUMN|CONSTRAINT)|DROP COLUMN)\]/g
  );
  assert.equal(findings?.length, 8, result.stderr);
});

test('stops CR-only line comments before UESCAPE clauses', () => {
  // PostgreSQL ends a `--` line comment at either CR or LF. A nested U&
  // string constant may carry its own UESCAPE clause after such a comment;
  // the clause reader must not swallow the rest of the migration. Simple
  // UESCAPE clauses (directly after a U& identifier or literal) must also
  // resume after the CR.
  const sql = [
    'ALTER TABLE U&"x" UESCAPE U&\'!0021\' --c\rUESCAPE \'!\' RENAME TO y;',
    'ALTER TABLE U&"x" UESCAPE U&\'!0021\' --c\rUESCAPE \'!\' DROP a;',
    'ALTER TABLE U&"x" UESCAPE U&\'!0021\' --c\rUESCAPE \'!\' DROP COLUMN a;',
    "DO $$ BEGIN EXECUTE U&'ALTER TABLE x RENAME!0020' UESCAPE U&'!0021' --c\rUESCAPE '!' || 'TO y'; END $$;",
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' COLLATE U&\"C\" UESCAPE U&'!0021' --c\rUESCAPE '!' || ' TO y'; END $$;",
    'ALTER TABLE U&"x" --c\rUESCAPE \'!\' RENAME TO y;',
    // LF, CRLF, and clean controls keep their existing behavior.
    'ALTER TABLE U&"x" UESCAPE U&\'!0021\' --c\nUESCAPE \'!\' RENAME TO y;',
    'ALTER TABLE U&"x" UESCAPE U&\'!0021\' --c\r\nUESCAPE \'!\' RENAME TO y;',
    'ALTER TABLE U&"x" UESCAPE U&\'!0021\' --c\rUESCAPE \'!\' OWNER TO app;',
  ].join('\n');

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 6\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 8\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 10\)/);
  assert.doesNotMatch(result.stderr, /\(line 11\)/);
  assert.doesNotMatch(result.stderr, /\[RENAME COLUMN\]/);
});

test('decodes Unicode escapes and UESCAPE clauses in U& EXECUTE literals', () => {
  // PostgreSQL decodes `U&'...'` Unicode escapes with the literal's escape
  // character: backslash by default, or the character from its own UESCAPE
  // clause. Both forms are literal syntax and must not split the command string
  // or leave the escapes undecoded (KAN-2700).
  const sql = [
    String.raw`DO $$ BEGIN EXECUTE U&'ALTER TABLE x RENAME\0020TO y'; END $$;`,
    String.raw`DO $$ BEGIN EXECUTE U&'ALTER TABLE x RENAME!0020TO y' UESCAPE '!'; END $$;`,
    String.raw`DO $$ BEGIN EXECUTE U&'ALTER TABLE x RENAME\+000020TO y'; END $$;`,
    String.raw`DO $$ BEGIN EXECUTE U&'ALTER TABLE x RENAME!0020COLUMN a TO b' UESCAPE '!'; END $$;`,
    String.raw`DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || U&'!0020TO y' UESCAPE '!'; END $$;`,
  ].join('\n');

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[RENAME COLUMN\] \(line 4\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 5\)/);
  const findings = result.stderr.match(/\[RENAME (?:TABLE|COLUMN|CONSTRAINT)\]/g) ?? [];
  assert.equal(findings.length, 5, result.stderr);
});

test('flags a unique index on an existing table as needing a data pre-check', () => {
  const result = runGuard('CREATE UNIQUE INDEX "User_email_key" ON "User"("email");');

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 1\)/
  );
  assert.match(result.stderr, /User_email_key/);
});

test('flags concurrent and IF NOT EXISTS unique indexes on an existing table', () => {
  const sql =
    'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "a_key" ON "User"("a");\n' +
    'CREATE UNIQUE INDEX IF NOT EXISTS "b_key" ON ONLY "User"("b");';

  const result = runGuard(sql);

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 1\)/
  );
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );
});

test('allows a unique index on a table created in the same migration', () => {
  const sql =
    'CREATE TABLE "New" ("id" TEXT NOT NULL, "email" TEXT);\n' +
    'CREATE UNIQUE INDEX "New_email_key" ON "New"("email");';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('allows a partial unique index on an existing table after cleanup', () => {
  const sql =
    'LOCK TABLE "User" IN SHARE ROW EXCLUSIVE MODE;\n' +
    'UPDATE "User" SET "providerId" = NULL WHERE "providerId" = \'\';\n' +
    'CREATE UNIQUE INDEX "User_providerName_providerId_key"\n' +
    'ON "User"("providerName", "providerId")\n' +
    'WHERE "providerId" IS NOT NULL AND "providerId" <> \'\';';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no destructive statements found/);
});

test('flags full unique indexes with WHERE inside $ or non-ASCII identifiers', () => {
  const sql =
    'CREATE UNIQUE INDEX x$WHERE$x ON "User"("email");\n' +
    'CREATE UNIQUE INDEX x©WHERE©x ON "User"("email");';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 1\).*x\$WHERE\$x/
  );
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\).*x©WHERE©x/
  );
  assert.equal(
    (result.stderr.match(/CREATE UNIQUE INDEX \(needs a data pre-check\)/g) ?? []).length,
    2,
    result.stderr
  );
});

test('flags full unique indexes with WHERE after a long unquoted identifier', () => {
  const longIdentifier = `${'x'.repeat(128)}WHERE`;
  const sql =
    `CREATE UNIQUE INDEX "User_email_key" ON "User"(${longIdentifier});\n` +
    `CREATE UNIQUE INDEX "User_email_key" ON ${longIdentifier}("email");`;

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 1\).*User_email_key/
  );
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\).*User_email_key/
  );
  assert.equal(
    (result.stderr.match(/CREATE UNIQUE INDEX \(needs a data pre-check\)/g) ?? []).length,
    2,
    result.stderr
  );
});

test('does not treat quoted or commented WHERE as a partial index predicate', () => {
  const sql =
    'CREATE UNIQUE INDEX "a_where_key" ON "User"("email") /* WHERE "x" IS NOT NULL */;\n' +
    'CREATE UNIQUE INDEX "User_email_key" ON "WHERE"("email");';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.equal(
    (result.stderr.match(/CREATE UNIQUE INDEX \(needs a data pre-check\)/g) ?? []).length,
    2,
    result.stderr
  );
});

test('still flags a full unique index beside a partial unique index', () => {
  const sql =
    'CREATE UNIQUE INDEX "User_providerName_providerId_key" ON "User"("providerName") WHERE "providerId" IS NOT NULL;\n' +
    'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /User_email_key/);
  assert.doesNotMatch(result.stderr, /User_providerName_providerId_key/);
});

test('flags a unique index on an existing table after an unrelated CREATE TABLE', () => {
  const sql =
    'CREATE TABLE "New" ("id" TEXT NOT NULL);\n' +
    'CREATE UNIQUE INDEX "User_a_key" ON "User"("a");';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /User_a_key/);
  assert.doesNotMatch(result.stderr, /New_/);
});

test('scans executable code bodies and EXECUTE strings for unique indexes', () => {
  const sql =
    "DO $$ BEGIN CREATE UNIQUE INDEX \"a_key\" ON \"Existing\"(\"a\"); END $$;\n" +
    "DO $$ BEGIN EXECUTE 'CREATE UNIQUE INDEX \"b_key\" ON \"Existing\"(\"b\")'; END $$;\n" +
    "COMMENT ON TABLE \"Existing\" IS 'CREATE UNIQUE INDEX fake ON Existing(a)';";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 1\)/
  );
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );
  assert.equal((result.stderr.match(/CREATE UNIQUE INDEX \(needs a data pre-check\)/g) ?? []).length, 2, result.stderr);
});

test('flags ALTER COLUMN SET DATA TYPE and TYPE on an existing table', () => {
  const sql =
    'ALTER TABLE "User" ALTER COLUMN "age" SET DATA TYPE BIGINT;\n' +
    'ALTER TABLE "User" ALTER "age" TYPE TEXT USING "age"::text;\n' +
    'ALTER TABLE "User" ALTER COLUMN "name" SET DEFAULT \'x\';\n' +
    'ALTER TABLE "User" ALTER COLUMN "name" DROP NOT NULL;';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /\[ALTER COLUMN TYPE \(needs a data pre-check\)\] \(line 1\)/
  );
  assert.match(
    result.stderr,
    /\[ALTER COLUMN TYPE \(needs a data pre-check\)\] \(line 2\)/
  );
  assert.equal((result.stderr.match(/ALTER COLUMN TYPE \(needs a data pre-check\)/g) ?? []).length, 2, result.stderr);
});

test('allows a column type change on a table created in the same migration', () => {
  const sql =
    'CREATE TABLE "New" ("value" TEXT);\n' +
    'ALTER TABLE "New" ALTER COLUMN "value" SET DATA TYPE INTEGER;';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
});

test('flags a type change run from a DO block or EXECUTE string', () => {
  const sql =
    "DO $$ BEGIN ALTER TABLE \"Existing\" ALTER COLUMN a TYPE BIGINT; END $$;\n" +
    "DO $$ BEGIN EXECUTE 'ALTER TABLE \"Existing\" ALTER COLUMN b SET DATA TYPE TEXT'; END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /\[ALTER COLUMN TYPE \(needs a data pre-check\)\] \(line 1\)/
  );
  assert.match(
    result.stderr,
    /\[ALTER COLUMN TYPE \(needs a data pre-check\)\] \(line 2\)/
  );
});

test('flags ADD CONSTRAINT FOREIGN KEY on an existing table', () => {
  const sql =
    'ALTER TABLE "Post" ADD CONSTRAINT "Post_user_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id");\n' +
    'ALTER TABLE "Post" ADD FOREIGN KEY ("groupId") REFERENCES "Group"("id");';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /\[ADD FOREIGN KEY \(needs a data pre-check\)\] \(line 1\)/
  );
  assert.match(result.stderr, /Post_user_fkey/);
  assert.match(
    result.stderr,
    /\[ADD FOREIGN KEY \(needs a data pre-check\)\] \(line 2\)/
  );
  assert.equal((result.stderr.match(/ADD FOREIGN KEY \(needs a data pre-check\)/g) ?? []).length, 2, result.stderr);
});

test('allows foreign keys on a table created in the same migration', () => {
  const sql =
    'CREATE TABLE "Parent" ("id" TEXT NOT NULL);\n' +
    'CREATE TABLE "Child" ("id" TEXT NOT NULL, "parentId" TEXT,\n' +
    '  CONSTRAINT "Child_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Parent"("id"));\n' +
    'ALTER TABLE "Child" ADD CONSTRAINT "Child_parent_fk2" FOREIGN KEY ("parentId") REFERENCES "Parent"("id");';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
});

test('ignores foreign key text in comments and strings, but scans executable bodies', () => {
  const sql =
    '-- ALTER TABLE "Post" ADD CONSTRAINT fk FOREIGN KEY ("a") REFERENCES "b"("id");\n' +
    "COMMENT ON TABLE \"Post\" IS 'ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES b(id)';\n" +
    "DO $$ BEGIN ALTER TABLE \"Post\" ADD CONSTRAINT \"Post_a_fkey\" FOREIGN KEY (\"a\") REFERENCES \"b\"(\"id\"); END $$;";

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /\[ADD FOREIGN KEY \(needs a data pre-check\)\] \(line 3\)/
  );
  assert.equal((result.stderr.match(/ADD FOREIGN KEY \(needs a data pre-check\)/g) ?? []).length, 1, result.stderr);
});

test('flags DROP TYPE as destructive but keeps ALTER TABLE DROP type as a column drop', () => {
  const dropType = runGuard('DROP TYPE "LegacyStatus";');
  assert.equal(dropType.status, 1);
  assert.match(dropType.stderr, /\[DROP TYPE\] \(line 1\)/);

  const columnDrop = runGuard('ALTER TABLE "T" DROP type;');
  assert.equal(columnDrop.status, 1, columnDrop.stderr);
  assert.match(columnDrop.stderr, /\[DROP COLUMN\] \(line 1\)/);
  assert.doesNotMatch(columnDrop.stderr, /\[DROP TYPE\]/);
});

test('ALLOW_DESTRUCTIVE_SCHEMA=true overrides data pre-check findings', () => {
  const result = runGuard('CREATE UNIQUE INDEX "x" ON "Existing"("a");', {
    ALLOW_DESTRUCTIVE_SCHEMA: 'true',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /overriding/);
});

test('treats CREATE TABLE IF NOT EXISTS and CTAS as existing tables for pre-checks', () => {
  const conditional = runGuard(
    'CREATE TABLE IF NOT EXISTS "User" ("id" TEXT);\n' +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");\n' +
      'ALTER TABLE "User" ALTER COLUMN "id" SET DATA TYPE BIGINT;\n' +
      'ALTER TABLE "User" ADD CONSTRAINT "fk" FOREIGN KEY ("id") REFERENCES "Other"("id");'
  );
  assert.equal(conditional.status, 1, conditional.stderr);
  assert.match(
    conditional.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );
  assert.match(
    conditional.stderr,
    /\[ALTER COLUMN TYPE \(needs a data pre-check\)\] \(line 3\)/
  );
  assert.match(
    conditional.stderr,
    /\[ADD FOREIGN KEY \(needs a data pre-check\)\] \(line 4\)/
  );

  const ctas = runGuard(
    'CREATE TABLE "Copied" AS SELECT * FROM "User";\n' +
      'CREATE UNIQUE INDEX "Copied_email_key" ON "Copied"("email");'
  );
  assert.equal(ctas.status, 1, ctas.stderr);
  assert.match(
    ctas.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );

  const ctasWithColumns = runGuard(
    'CREATE TABLE "Copied" ("id" TEXT) AS SELECT "id" FROM "User";\n' +
      'CREATE UNIQUE INDEX "Copied_id_key" ON "Copied"("id");'
  );
  assert.equal(ctasWithColumns.status, 1, ctasWithColumns.stderr);
  assert.match(
    ctasWithColumns.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );
});

test('decodes U&-escaped relation names for data pre-checks', () => {
  const existing = runGuard(
    'ALTER TABLE U&"Existing" ALTER COLUMN "a" SET DATA TYPE BIGINT;\n' +
      'ALTER TABLE U&"Existing" ADD CONSTRAINT "fk" FOREIGN KEY ("a") REFERENCES "Other"("id");'
  );
  assert.equal(existing.status, 1, existing.stderr);
  assert.match(existing.stderr, /ALTER COLUMN TYPE \(needs a data pre-check\)/);
  assert.match(existing.stderr, /ADD FOREIGN KEY \(needs a data pre-check\)/);

  const created = runGuard(
    'CREATE TABLE U&"New" ("id" TEXT, "a" TEXT);\n' +
      'CREATE UNIQUE INDEX "New_a_key" ON U&"New"("a");'
  );
  assert.equal(created.status, 0, created.stderr);

  const uescape = runGuard(
    'CREATE TABLE U&"New!0020Table" UESCAPE \'!\' ("id" TEXT, "a" TEXT);\n' +
      'CREATE UNIQUE INDEX "New_Table_a_key" ON U&"New!0020Table" UESCAPE \'!\' ("a");'
  );
  assert.equal(uescape.status, 0, uescape.stderr);
});

test('masks SQL-standard BEGIN ATOMIC function bodies in data pre-checks', () => {
  const registers = runGuard(
    'CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC\n' +
      '  CREATE TABLE "User" ("id" text);\n' +
      'END;\n' +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");'
  );
  assert.equal(registers.status, 1, registers.stderr);
  assert.match(
    registers.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 4\)/
  );

  const onlyInside = runGuard(
    'CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC\n' +
      '  ALTER TABLE "User" ALTER COLUMN "a" SET DATA TYPE BIGINT;\n' +
      '  CREATE UNIQUE INDEX "User_email_key" ON "User"("email");\n' +
      '  ALTER TABLE "User" ADD CONSTRAINT "fk" FOREIGN KEY ("a") REFERENCES "Other"("id");\n' +
      'END;'
  );
  assert.equal(onlyInside.status, 0, onlyInside.stderr);
});

test('shares created tables in order across executed DO and EXECUTE scopes', () => {
  const doAfter = runGuard(
    'CREATE TABLE "New" ("id" text, "a" text);\n' +
      'DO $$ BEGIN CREATE UNIQUE INDEX "n_a_key" ON "New"("a"); END $$;'
  );
  assert.equal(doAfter.status, 0, doAfter.stderr);

  const doBefore = runGuard(
    'DO $$ BEGIN CREATE TABLE "New" ("id" text, "a" text); END $$;\n' +
      'CREATE UNIQUE INDEX "n_a_key" ON "New"("a");'
  );
  assert.equal(doBefore.status, 0, doBefore.stderr);

  const executeAfter = runGuard(
    'CREATE TABLE "New" ("id" text, "a" text);\n' +
      "DO $$ BEGIN EXECUTE 'CREATE UNIQUE INDEX \"n_a_key\" ON \"New\"(\"a\")'; END $$;"
  );
  assert.equal(executeAfter.status, 0, executeAfter.stderr);

  const functionBody = runGuard(
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$\n' +
      'BEGIN CREATE TABLE "User" ("id" text); END $$;\n' +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");'
  );
  assert.equal(functionBody.status, 1, functionBody.stderr);
  assert.match(
    functionBody.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 3\)/
  );
});

test('does not register tables created in conditional or exception-handled DO/EXECUTE bodies', () => {
  const conditionalDo = runGuard(
    'DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE tablename = \'User\') ' +
      'THEN CREATE TABLE "User" ("id" text); END IF; END $$;\n' +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");'
  );
  assert.equal(conditionalDo.status, 1, conditionalDo.stderr);
  assert.match(
    conditionalDo.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );

  const exceptionDo = runGuard(
    'DO $$ BEGIN CREATE TABLE "User" ("id" text); ' +
      'EXCEPTION WHEN duplicate_table THEN NULL; END $$;\n' +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");'
  );
  assert.equal(exceptionDo.status, 1, exceptionDo.stderr);
  assert.match(
    exceptionDo.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );

  const conditionalExecute = runGuard(
    'DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE tablename = \'User\') ' +
      "THEN EXECUTE 'CREATE TABLE \"User\" (\"id\" text)'; END IF; END $$;\n" +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");'
  );
  assert.equal(conditionalExecute.status, 1, conditionalExecute.stderr);
  assert.match(
    conditionalExecute.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );

  const loopDo = runGuard(
    'DO $$ BEGIN LOOP CREATE TABLE "User" ("id" text); EXIT; END LOOP; END $$;\n' +
      'ALTER TABLE "User" ALTER COLUMN "id" SET DATA TYPE BIGINT;'
  );
  assert.equal(loopDo.status, 1, loopDo.stderr);
  assert.match(
    loopDo.stderr,
    /\[ALTER COLUMN TYPE \(needs a data pre-check\)\] \(line 2\)/
  );

  const exceptionForeignKey = runGuard(
    'DO $$ BEGIN CREATE TABLE "User" ("id" text); ' +
      'EXCEPTION WHEN duplicate_table THEN NULL; END $$;\n' +
      'ALTER TABLE "User" ADD CONSTRAINT "fk" FOREIGN KEY ("id") REFERENCES "Other"("id");'
  );
  assert.equal(exceptionForeignKey.status, 1, exceptionForeignKey.stderr);
  assert.match(
    exceptionForeignKey.stderr,
    /\[ADD FOREIGN KEY \(needs a data pre-check\)\] \(line 2\)/
  );

  const unconditionalExecute = runGuard(
    "DO $$ BEGIN EXECUTE 'CREATE TABLE \"New\" (\"id\" text, \"a\" text)'; END $$;\n" +
      'CREATE UNIQUE INDEX "n_a_key" ON "New"("a");'
  );
  assert.equal(unconditionalExecute.status, 0, unconditionalExecute.stderr);
});

test('does not exempt tables created by conditional or unresolved EXECUTE expressions', () => {
  const caseExecute = runGuard(
    "DO $$ BEGIN EXECUTE CASE WHEN (SELECT count(*) FROM pg_tables WHERE tablename = 'User') = 0 " +
      "THEN 'CREATE TABLE \"User\" (\"id\" text)' ELSE 'SELECT 1' END; END $$;\n" +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");'
  );
  assert.equal(caseExecute.status, 1, caseExecute.stderr);
  assert.match(
    caseExecute.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );

  const coalesceExecute = runGuard(
    "DO $$ BEGIN EXECUTE COALESCE('CREATE TABLE \"User\" (\"id\" text)', 'SELECT 1'); END $$;\n" +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");'
  );
  assert.equal(coalesceExecute.status, 1, coalesceExecute.stderr);
  assert.match(
    coalesceExecute.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );

  const unresolvedExecute = runGuard(
    'DO $$ DECLARE def text; BEGIN EXECUTE \'CREATE TABLE "User" \' || def; END $$;\n' +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");'
  );
  assert.equal(unresolvedExecute.status, 1, unresolvedExecute.stderr);
  assert.match(
    unresolvedExecute.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );

  const unconditionalExecute = runGuard(
    "DO $$ BEGIN EXECUTE 'CREATE TABLE \"New\" (\"id\" text, \"a\" text)'; END $$;\n" +
      'CREATE UNIQUE INDEX "n_a_key" ON "New"("a");'
  );
  assert.equal(unconditionalExecute.status, 0, unconditionalExecute.stderr);
});

test('does not exempt conditional or exception-handled CREATE TABLE inside function bodies', () => {
  const conditionalFunction = runGuard(
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$\n' +
      "BEGIN IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'User') THEN\n" +
      'CREATE TABLE "User" ("id" text, "email" text); END IF;\n' +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email"); END $$;'
  );
  assert.equal(conditionalFunction.status, 1, conditionalFunction.stderr);
  assert.match(
    conditionalFunction.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 4\)/
  );

  const exceptionFunction = runGuard(
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$\n' +
      'BEGIN BEGIN CREATE TABLE "User" ("id" text, "email" text);\n' +
      'EXCEPTION WHEN duplicate_table THEN NULL; END;\n' +
      'CREATE UNIQUE INDEX "User_email_key" ON "User"("email"); END $$;'
  );
  assert.equal(exceptionFunction.status, 1, exceptionFunction.stderr);
  assert.match(
    exceptionFunction.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 4\)/
  );

  const existingTableFunction = runGuard(
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$\n' +
      'BEGIN CREATE UNIQUE INDEX "User_email_key" ON "User"("email"); END $$;'
  );
  assert.equal(existingTableFunction.status, 1, existingTableFunction.stderr);
  assert.match(
    existingTableFunction.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );

  const unconditionalCreatedTableFunction = runGuard(
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$\n' +
      'BEGIN CREATE TABLE "New" ("id" text, "a" text);\n' +
      'CREATE UNIQUE INDEX "n_a_key" ON "New"("a"); END $$;'
  );
  assert.equal(
    unconditionalCreatedTableFunction.status,
    0,
    unconditionalCreatedTableFunction.stderr
  );
});

test('acknowledged unique index passes and is reported as acknowledged', () => {
  const sql =
    '-- schema-guard: data-precheck the migration deduplicates first\n' +
    'CREATE UNIQUE INDEX "User_email_key" ON "User"("email");';

  const result = runGuard(sql);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /acknowledged data pre-check finding/);
  assert.match(
    result.stderr,
    /\[acknowledged\] \[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/
  );
  assert.match(result.stderr, /the migration deduplicates first/);
  assert.match(result.stdout, /1 data pre-check finding\(s\) acknowledged/);
});

test('unacknowledged unique index still fails when another statement is acknowledged', () => {
  const sql =
    '-- schema-guard: data-precheck known empty table\n' +
    'CREATE UNIQUE INDEX "a_key" ON "Existing"("a");\n' +
    'CREATE UNIQUE INDEX "b_key" ON "Existing"("b");';

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[acknowledged\].*a_key/);
  assert.match(
    result.stderr,
    /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 3\): CREATE UNIQUE INDEX "b_key"/
  );
});

test('a data pre-check acknowledgement with an empty reason fails', () => {
  for (const comment of [
    '-- schema-guard: data-precheck',
    '-- schema-guard: data-precheck   ',
    '/* schema-guard: data-precheck */',
  ]) {
    const result = runGuard(
      `${comment}\nCREATE UNIQUE INDEX "User_email_key" ON "User"("email");`
    );
    assert.equal(result.status, 1, `${comment}: ${result.stderr}`);
    assert.match(
      result.stderr,
      /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\] \(line 2\)/,
      comment
    );
    assert.match(
      result.stderr,
      /\[INVALID DATA PRE-CHECK ACKNOWLEDGEMENT \(reason required\)\] \(line 1\)/,
      comment
    );
    assert.match(result.stderr, /requires a non-empty reason/, comment);
    assert.doesNotMatch(result.stderr, /\[acknowledged\]/, comment);
  }
});

test('a data pre-check acknowledgement has no effect on DROP, RENAME or NOT NULL findings', () => {
  const drop = runGuard(
    '-- schema-guard: data-precheck reviewed drop\nDROP TABLE "Gone";'
  );
  assert.equal(drop.status, 1, drop.stderr);
  assert.match(drop.stderr, /\[DROP TABLE\] \(line 2\)/);
  assert.doesNotMatch(drop.stderr, /\[acknowledged\]/);

  const rename = runGuard(
    '-- schema-guard: data-precheck reviewed rename\nALTER TABLE "X" RENAME "a" TO "b";'
  );
  assert.equal(rename.status, 1, rename.stderr);
  assert.match(rename.stderr, /\[RENAME COLUMN\] \(line 2\)/);
  assert.doesNotMatch(rename.stderr, /\[acknowledged\]/);

  const notNull = runGuard(
    '-- schema-guard: data-precheck backfilled\n' +
      'ALTER TABLE "X" ADD COLUMN "required" TEXT NOT NULL;'
  );
  assert.equal(notNull.status, 1, notNull.stderr);
  assert.match(notNull.stderr, /ADD COLUMN NOT NULL \(no DEFAULT\)/);
  assert.doesNotMatch(notNull.stderr, /\[acknowledged\]/);

  const mixed = runGuard(
    '-- schema-guard: data-precheck backfilled\n' +
      'ALTER TABLE "X" ALTER COLUMN "a" SET DATA TYPE BIGINT, ALTER COLUMN "b" SET NOT NULL;'
  );
  assert.equal(mixed.status, 1, mixed.stderr);
  assert.match(mixed.stderr, /\[acknowledged\].*ALTER COLUMN TYPE/);
  assert.match(mixed.stderr, /\[ALTER COLUMN SET NOT NULL\]/);
});

test('a data pre-check acknowledgement covers ALTER TABLE pre-check clauses only for its statement', () => {
  const acknowledged = runGuard(
    '-- schema-guard: data-precheck orphans are cleaned first\n' +
      'ALTER TABLE "Post" ADD CONSTRAINT "Post_user_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id"),\n' +
      'ALTER COLUMN "age" SET DATA TYPE BIGINT;'
  );
  assert.equal(acknowledged.status, 0, acknowledged.stderr);
  assert.match(acknowledged.stderr, /\[acknowledged\] \[ADD FOREIGN KEY/);
  assert.match(acknowledged.stderr, /\[acknowledged\] \[ALTER COLUMN TYPE/);
  assert.match(acknowledged.stdout, /2 data pre-check finding\(s\) acknowledged/);

  const blankLine = runGuard(
    '-- schema-guard: data-precheck orphans are cleaned first\n\n' +
      'ALTER TABLE "Post" ADD FOREIGN KEY ("userId") REFERENCES "User"("id");'
  );
  assert.equal(blankLine.status, 1, blankLine.stderr);
  assert.match(blankLine.stderr, /\[ADD FOREIGN KEY \(needs a data pre-check\)\]/);

  const sameLine = runGuard(
    '-- schema-guard: data-precheck first only\n' +
      'CREATE UNIQUE INDEX "a_key" ON "Existing"("a"); CREATE UNIQUE INDEX "b_key" ON "Existing"("b");'
  );
  assert.equal(sameLine.status, 1, sameLine.stderr);
  assert.match(sameLine.stderr, /\[acknowledged\].*a_key/);
  assert.match(sameLine.stderr, /\[CREATE UNIQUE INDEX \(needs a data pre-check\)\]/);
  assert.match(sameLine.stderr, /b_key/);
});

test('a data pre-check acknowledgement before a DO block covers pre-checks inside it', () => {
  const result = runGuard(
    '-- schema-guard: data-precheck cleanup runs in the DO block\n' +
      'DO $$ BEGIN\n' +
      '  CREATE UNIQUE INDEX "a_key" ON "Existing"("a");\n' +
      'END $$;'
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /\[acknowledged\] \[CREATE UNIQUE INDEX/);
});

test('--ignore-data-prechecks keeps destructive findings but suppresses pre-checks', () => {
  const precheckOnly = spawnSync(
    process.execPath,
    [guard, '--ignore-data-prechecks'],
    {
      input: 'CREATE UNIQUE INDEX "x" ON "Existing"("a");',
      encoding: 'utf8',
      env: { ...process.env, ALLOW_DESTRUCTIVE_SCHEMA: '' },
    }
  );
  assert.equal(precheckOnly.status, 0, precheckOnly.stderr);
  assert.doesNotMatch(precheckOnly.stderr, /needs a data pre-check/);

  const withDestructive = spawnSync(
    process.execPath,
    [guard, '--ignore-data-prechecks'],
    {
      input: 'CREATE UNIQUE INDEX "x" ON "Existing"("a");\nDROP TABLE "Gone";',
      encoding: 'utf8',
      env: { ...process.env, ALLOW_DESTRUCTIVE_SCHEMA: '' },
    }
  );
  assert.equal(withDestructive.status, 1, withDestructive.stderr);
  assert.match(withDestructive.stderr, /\[DROP TABLE\]/);
  assert.doesNotMatch(withDestructive.stderr, /needs a data pre-check/);
});

test('optional COLUMN support does not change results for committed migrations', () => {
  const migrationsRoot = join(
    dirname(fileURLToPath(import.meta.url)),
    '../../libraries/nestjs-libraries/src/database/prisma/migrations'
  );
  const migrationFiles = readdirSync(migrationsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(migrationsRoot, entry.name, 'migration.sql'))
    .filter((file) => existsSync(file));

  const flagged = [];
  for (const file of migrationFiles) {
    const result = spawnSync(process.execPath, [guard, '--file', file], {
      encoding: 'utf8',
      env: { ...process.env, ALLOW_DESTRUCTIVE_SCHEMA: '' },
    });
    if (result.status !== 0) flagged.push(basename(dirname(file)));
  }

  // These historical migrations are intentionally destructive and were applied
  // with the override, or contain the data pre-check findings added for
  // KAN-2747 (unique index / foreign key on an existing table). Every other
  // committed migration must stay clean; a migration whose pre-check statement
  // carries a `-- schema-guard: data-precheck <reason>` acknowledgement passes
  // the guard and therefore leaves this flagged list.
  assert.deepEqual(flagged.sort(), [
    '20260701000000_drop_exising_plug_data',
    '20260705100000_alert_rule_integration_fk',
    '20260830180000_no_legacy_v1',
    '20260915000000_drop_customer',
    '20261015201234_design_template_folders',
    '20261021000000_design_version_creator_setnull',
    '20261102160000_add_user_preferred_language_and_email_campaigns',
    '20261112020000_brand_studio_knowledge',
    '20261119024500_add_design_batches',
    '20261206210341_add_organization_post_pause',
    '20261206224037_add_campaign_brand',
    '20261207145957_add_design_folders',
    '20261208222653_inbox_phase1',
    '20261210195000_video_render_idempotency',
    '20261211120000_used_codes_unique_code',
    '20261212000004_user_provider_identity_unique',
    '20261212000005_add_file_storage_provider',
    '20261212091500_instance_identity_singleton',
    '20261212120000_analytics_org_cascade',
    '20261213120000_campaign_copy_idempotency',
    '20261215000000_media_job_credit_metering',
    '20261218150000_email_log_delivery_identity_unique_idx',
    '20261219000000_file_save_attempt_key_concurrent_idx',
  ]);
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

test('stops CR-only line comments before destructive ALTER TABLE and DROP statements', () => {
  const sql = [
    'ALTER TABLE "x" --c\rRENAME TO y;',
    'ALTER TABLE "x" DROP --c\rCOLUMN a;',
    'DROP --c\rTABLE "x";',
    '--c\rDROP TABLE "y";',
    'ALTER TABLE "x" ADD COLUMN a TEXT --c\rNOT NULL;',
    'ALTER TABLE "x" ALTER COLUMN a --c\rSET NOT NULL;',
    'ALTER TABLE "x" ADD COLUMN a TEXT, --c\rADD COLUMN b TEXT NOT NULL;',
  ].join('\n');

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[DROP COLUMN\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 4\)/);
  assert.match(result.stderr, /\[ADD COLUMN NOT NULL \(no DEFAULT\)\]/);
  assert.match(result.stderr, /\[ALTER COLUMN SET NOT NULL\]/);
  assert.match(result.stderr, /\bADD COLUMN b TEXT NOT NULL\b/);
});

test('stops CR-only line comments inside EXECUTE expressions', () => {
  const sql = [
    "DO $$ BEGIN EXECUTE 'DROP' --c\r || ' TABLE x'; END $$;",
    "DO $$ BEGIN EXECUTE 'ALTER TABLE x RENAME' || --c\r ' TO y'; END $$;",
    "DO $$ BEGIN EXECUTE 'SELECT 1' || --c\r ' DROP TABLE z'; END $$;",
  ].join('\n');

  const result = runGuard(sql);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 1\)/);
  assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  assert.match(result.stderr, /\[DROP TABLE\] \(line 3\)/);
});

test('keeps LF and CRLF line comments terminating before renames', () => {
  for (const separator of ['\n', '\r\n']) {
    const result = runGuard(`ALTER TABLE "x" --c${separator}RENAME TO y;`);

    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /\[RENAME TABLE\] \(line 2\)/);
  }
});
