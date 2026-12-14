#!/usr/bin/env node
/**
 * schema-destructive-guard.mjs
 *
 * Reads forward-migration SQL (the output of `prisma migrate diff --script`) and
 * flags destructive / unsafe statements that `prisma db push --accept-data-loss`
 * would otherwise apply silently:
 *
 *   - DROP TABLE
 *   - DROP COLUMN
 *   - DROP CONSTRAINT
 *   - ADD COLUMN ... NOT NULL  without a DEFAULT (breaks on existing rows)
 *   - ALTER COLUMN ... SET NOT NULL (breaks on existing NULL rows)
 *
 * Usage:
 *   node tools/db/schema-destructive-guard.mjs --file path/to/pending.sql
 *   cat pending.sql | node tools/db/schema-destructive-guard.mjs
 *
 * Exit codes:
 *   1  destructive/unsafe statement(s) found and ALLOW_DESTRUCTIVE_SCHEMA !== 'true'
 *   0  clean, or override set via ALLOW_DESTRUCTIVE_SCHEMA=true
 *
 * No external dependencies (Node built-ins only).
 */

import { readFileSync } from 'node:fs';

function readInput() {
  const args = process.argv.slice(2);
  const fileFlag = args.indexOf('--file');
  if (fileFlag !== -1) {
    const filePath = args[fileFlag + 1];
    if (!filePath) {
      console.error('schema-destructive-guard: --file requires a path argument');
      process.exit(2);
    }
    return readFileSync(filePath, 'utf8');
  }
  // Fall back to stdin.
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Split `sql` on `delimiter` (',' or ';') at the top level only. Delimiters inside
 * parentheses (e.g. DECIMAL(10,2), VARCHAR(255)), quoted identifiers, string
 * literals, or comments do not split.
 */
function splitTopLevel(sql, delimiter) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (char === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (char === quote) {
        // Doubled quote = escaped quote inside the literal/identifier.
        if (next === quote) i++;
        else quote = null;
      }
      continue;
    }

    if (char === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (char === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '(') {
      depth++;
      continue;
    }
    if (char === ')') {
      if (depth > 0) depth--;
      continue;
    }
    if (char === delimiter && depth === 0) {
      parts.push(sql.slice(start, i));
      start = i + 1;
    }
  }

  parts.push(sql.slice(start));
  return parts;
}

function findDestructive(sql) {
  const findings = [];
  const lines = sql.split(/\r?\n/);

  // ADD COLUMN ... NOT NULL without DEFAULT may span lines; normalise statements
  // by splitting on ';' for the ADD COLUMN check while keeping per-line detection
  // for the DROP checks (which are line-scoped in Prisma's generated SQL).
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const upper = line.toUpperCase();

    if (/\bDROP\s+TABLE\b/.test(upper)) {
      findings.push({ line: i + 1, kind: 'DROP TABLE', text: line.trim() });
    }
    if (/\bDROP\s+COLUMN\b/.test(upper)) {
      findings.push({ line: i + 1, kind: 'DROP COLUMN', text: line.trim() });
    }
    if (/\bDROP\s+CONSTRAINT\b/.test(upper)) {
      findings.push({ line: i + 1, kind: 'DROP CONSTRAINT', text: line.trim() });
    }
  }

  // ADD COLUMN ... NOT NULL without DEFAULT and ALTER COLUMN ... SET NOT NULL —
  // evaluate per clause, not per statement: Prisma folds many clauses into one
  // ALTER TABLE, so a nullable ADD COLUMN, a DROP NOT NULL, and a SET NOT NULL can
  // share a statement. Each unsafe clause is reported on its own.
  for (const stmt of splitTopLevel(sql, ';')) {
    for (const clause of splitTopLevel(stmt, ',')) {
      const addColumn = /\bADD\s+COLUMN\b/i.exec(clause);
      if (addColumn) {
        const definition = clause.slice(addColumn.index);
        if (/\bNOT\s+NULL\b/i.test(definition) && !/\bDEFAULT\b/i.test(definition)) {
          findings.push({
            line: null,
            kind: 'ADD COLUMN NOT NULL (no DEFAULT)',
            text: definition.trim().replace(/\s+/g, ' '),
          });
        }
      }

      const alterColumn = /\bALTER\s+COLUMN\b/i.exec(clause);
      if (alterColumn) {
        const definition = clause.slice(alterColumn.index);
        if (/\bSET\s+NOT\s+NULL\b/i.test(definition)) {
          findings.push({
            line: null,
            kind: 'ALTER COLUMN SET NOT NULL',
            text: definition.trim().replace(/\s+/g, ' '),
          });
        }
      }
    }
  }

  return findings;
}

const sql = readInput();

if (!sql || sql.trim().length === 0) {
  console.error('schema-destructive-guard: empty input — upstream migration diff likely failed.');
  process.exit(2);
}

const findings = findDestructive(sql);

if (findings.length === 0) {
  console.log('schema-destructive-guard: no destructive statements found.');
  process.exit(0);
}

console.error('schema-destructive-guard: destructive / unsafe schema statements detected:');
for (const f of findings) {
  const where = f.line ? `line ${f.line}` : 'statement';
  console.error(`  [${f.kind}] (${where}): ${f.text}`);
}

if (process.env.ALLOW_DESTRUCTIVE_SCHEMA === 'true') {
  console.error('\nALLOW_DESTRUCTIVE_SCHEMA=true — overriding (review the expand/contract plan).');
  process.exit(0);
}

console.error(
  '\nBlocked. These changes are destructive under `prisma db push --accept-data-loss`.\n' +
    'Provide an expand/contract plan and re-run with ALLOW_DESTRUCTIVE_SCHEMA=true to override.'
);
process.exit(1);
