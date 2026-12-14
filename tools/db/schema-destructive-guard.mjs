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
 * literals, or comments do not split. Returns the start/end offsets so callers
 * can slice a masked copy for parsing and the original text for reporting.
 */
function splitTopLevelSpans(sql, delimiter) {
  const spans = [];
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
      spans.push({ start, end: i });
      start = i + 1;
    }
  }

  spans.push({ start, end: sql.length });
  return spans;
}

/**
 * Replace the contents of SQL comments and quoted string literals/identifiers
 * with spaces, preserving newlines so findings still report the original line.
 * The DROP keyword checks must not match text that PostgreSQL treats as data
 * (`SET DEFAULT 'DROP TABLE'`) or as a comment (`-- DROP TABLE`).
 *
 * Dollar-quoted bodies are left visible by default because a DO block or
 * function body can execute a real DROP. Pass `maskDollarQuoted` when the text
 * is only being scanned for keywords (e.g. the ADD COLUMN `DEFAULT` check);
 * pass a `bodies` array to collect the inner offsets of every masked
 * dollar-quoted body and single-quoted literal so the caller can scan them on
 * their own (`DO '...'`, `EXECUTE '...'` and function bodies run at migration
 * time).
 */
function maskCommentsAndQuotes(sql, { maskDollarQuoted = false, bodies = null } = {}) {
  const chars = sql.split('');
  let quote = null;
  let backslashEscapes = false;
  let quoteStart = -1;
  let inLineComment = false;
  let blockCommentDepth = 0;

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (char === '\n') inLineComment = false;
      else chars[i] = ' ';
      continue;
    }
    if (blockCommentDepth > 0) {
      // PostgreSQL block comments nest, so track the depth instead of closing
      // on the first `*/`.
      if (char === '/' && next === '*') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i++;
        blockCommentDepth++;
      } else if (char === '*' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i++;
        blockCommentDepth--;
      } else if (char !== '\n') {
        chars[i] = ' ';
      }
      continue;
    }
    if (quote) {
      if (backslashEscapes && char === '\\') {
        // E'...' strings: a backslash escapes the next character (incl. a quote).
        chars[i] = ' ';
        if (next !== undefined && next !== '\n') chars[i + 1] = ' ';
        i++;
        continue;
      }
      if (char === quote) {
        // Doubled quote = escaped quote inside the literal/identifier.
        chars[i] = ' ';
        if (next === quote) {
          chars[i + 1] = ' ';
          i++;
        } else {
          if (quote === "'") {
            bodies?.push({
              start: quoteStart + 1,
              end: i,
              escapes: backslashEscapes,
              stringLiteral: true,
            });
          }
          quote = null;
        }
      } else if (char !== '\n') {
        chars[i] = ' ';
      }
      continue;
    }

    if (char === '-' && next === '-') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i++;
      inLineComment = true;
      continue;
    }
    if (char === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i++;
      blockCommentDepth = 1;
      continue;
    }
    if (char === '$' && !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? '')) {
      // Dollar-quoted body ($$...$$ / $tag$...$tag$). Its text is kept visible
      // to the DROP checks by default; `maskDollarQuoted` masks it instead for
      // keyword-only scans. Either way, quotes and comment markers inside it
      // must not open a masked region that hides SQL after the body.
      const dollarTag = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;
      dollarTag.lastIndex = i;
      const tag = dollarTag.exec(sql);
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        if (maskDollarQuoted) {
          // Treat the body as data: mask it (including its quotes, comments,
          // commas and semicolons) so keyword checks and clause splitting see
          // only the SQL outside it.
          const endExclusive = end === -1 ? sql.length : end + tag[0].length;
          bodies?.push({
            start: i + tag[0].length,
            end: end === -1 ? sql.length : end,
            stringLiteral: false,
          });
          for (let j = i; j < endExclusive; j++) {
            if (chars[j] !== '\n') chars[j] = ' ';
          }
          i = endExclusive - 1;
        } else {
          // A DO block or function body can run a real DROP, so its text stays
          // visible to the DROP checks, but quotes and comment markers inside it
          // must not open a masked region that hides SQL after the body.
          i = end === -1 ? sql.length : end + tag[0].length - 1;
        }
        continue;
      }
    }
    if (char === "'" || char === '"') {
      const escapes =
        char === "'" && /[Ee]/.test(sql[i - 1] ?? '') && !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? '');
      // `U&'...'` is a Unicode escape string literal; account for its prefix so
      // the literal can still be recognized as a code body after `DO`/`AS`.
      const unicodeEscape =
        char === "'" &&
        sql[i - 1] === '&' &&
        /[Uu]/.test(sql[i - 2] ?? '') &&
        !/[A-Za-z0-9_$]/.test(sql[i - 3] ?? '');
      const prefixStart = escapes ? i - 1 : unicodeEscape ? i - 2 : i;
      if (char === "'" && !maskDollarQuoted && opensCodeBody(chars, prefixStart)) {
        // `DO '...'` or a function body `AS '...'`: the literal is code that runs
        // at migration time. Skip it WITHOUT masking, like a dollar-quoted body.
        let j = i + 1;
        while (j < sql.length) {
          if (escapes && sql[j] === '\\') j += 2;
          else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
          else if (sql[j] === "'") break;
          else j++;
        }
        i = j;
        continue;
      }
      chars[i] = ' ';
      quote = char;
      quoteStart = i;
      backslashEscapes = escapes;
    }
  }

  return chars.join('');
}

// The word that ends just before `index` in the masked text, skipping whitespace
// (masked comments and quoted identifiers are whitespace by then).
function wordBefore(chars, index) {
  let end = index;
  while (end > 0 && /\s/.test(chars[end - 1])) end--;
  let start = end;
  while (start > 0 && /[A-Za-z0-9_]/.test(chars[start - 1])) start--;
  return { word: chars.slice(start, end).join('').toUpperCase(), start };
}

// True when a string literal starting at `index` is a code body:
// `DO '...'`, `DO LANGUAGE plpgsql '...'`, or `CREATE FUNCTION ... AS '...'`.
function opensCodeBody(chars, index) {
  let { word, start } = wordBefore(chars, index);
  if (word === 'DO' || word === 'AS') return true;
  if (word !== 'LANGUAGE') ({ word, start } = wordBefore(chars, start));
  return word === 'LANGUAGE' && wordBefore(chars, start).word === 'DO';
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

// PostgreSQL makes the `COLUMN` keyword optional for column operations on an
// ALTER TABLE: `DROP "y"`, `ADD "y" ...`, `ALTER "y" ...`. When the keyword is
// omitted, only the words that start a different table-level object or action
// in that verb's grammar are non-column. This is deliberately per verb and
// gated on the statement being an ALTER TABLE: words such as `type`, `value`,
// `identity`, `role`, `language` or `policy` are valid unquoted column names,
// while `DROP TYPE` / `ALTER TYPE ... ADD VALUE` are standalone statements and
// `DROP NOT NULL` / `DROP DEFAULT` are ALTER COLUMN subactions. `TABLE` and
// `FOREIGN` keep the `ALTER TABLE` statement head from matching as an action.
const NON_COLUMN_ACTION = {
  DROP: new Set(['CONSTRAINT']),
  ADD: new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'EXCLUDE', 'FOREIGN']),
  ALTER: new Set(['TABLE', 'FOREIGN', 'CONSTRAINT']),
};

// True when `masked` contains an `ALTER [FOREIGN] TABLE` statement head. Column
// operations are only valid there, so `ALTER TYPE ... ADD VALUE` and
// `ALTER INDEX ...` must not be read as column changes.
function isAlterTableStatement(masked) {
  return /\bALTER\s+(?:FOREIGN\s+)?TABLE\b/i.test(masked);
}

// The next token at or after `index` in the original SQL, skipping whitespace
// and comments: `"` for a quoted identifier, an upper-cased word, or the next
// character. Reads the original text because masking blanks quoted identifiers,
// which would make `ADD "y" "Enum" NOT NULL` look like `ADD NOT NULL`.
function tokenAt(sql, index) {
  let i = index;
  for (;;) {
    while (i < sql.length && /\s/.test(sql[i])) i++;
    if (sql.startsWith('--', i)) {
      const newline = sql.indexOf('\n', i);
      i = newline === -1 ? sql.length : newline;
    } else if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i) || sql.startsWith('*/', i)) {
          depth += sql[i] === '/' ? 1 : -1;
          i += 2;
        } else {
          i++;
        }
      }
    } else break;
  }
  const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i, i + 64));
  return word ? { token: word[0].toUpperCase(), end: i + word[0].length } : { token: sql[i] ?? '', end: i + 1 };
}

// True when the DROP/ADD/ALTER keyword ending at `index` acts on a column:
// `COLUMN`, or an optional `IF [NOT] EXISTS` and then a column name rather than
// the verb's non-column object/action keywords.
function isColumnTarget(sql, index, verb) {
  let { token, end } = tokenAt(sql, index);
  if (token === 'COLUMN') return true;
  if (token === 'IF') {
    ({ token, end } = tokenAt(sql, end));
    if (token === 'NOT') ({ token, end } = tokenAt(sql, end));
    if (token !== 'EXISTS') return false;
    ({ token } = tokenAt(sql, end));
  }
  return token === '"' || (/^[A-Z_]/.test(token) && !NON_COLUMN_ACTION[verb].has(token));
}

// True when the DROP at `index` of the masked text starts an ALTER TABLE action:
// it directly follows the `ALTER TABLE [IF EXISTS] [ONLY] name` head of its
// statement, or a comma inside one. A bare DROP anywhere else (`DROP ROUTINE`,
// `-- drop stale rows` in a DO body) is not a column drop.
function startsAlterTableAction(masked, index) {
  const head = masked.slice(masked.lastIndexOf(';', index - 1) + 1, index);
  if (!isAlterTableStatement(head)) return false;
  const alterTable = /\bALTER\s+(?:FOREIGN\s+)?TABLE\b/i.exec(head);
  const rest = head.slice(alterTable.index + alterTable[0].length);
  return /,\s*$/.test(rest) || /^[\w$\s."*]*$/.test(rest);
}

// The word that ends just before `index` in masked text, skipping whitespace
// (masked comments and quoted identifiers are whitespace by then). Unlike
// `wordBefore`, this works on the masked string instead of a char array.
function wordBeforeText(text, index) {
  let end = index;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  let start = end;
  while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) start--;
  return { word: text.slice(start, end).toUpperCase(), start };
}

// The next word after `index` in masked text, skipping whitespace.
function wordAfterText(text, index) {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) i++;
  const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(i, i + 64));
  return word ? word[0].toUpperCase() : '';
}

// True when `word` at `start` begins the `ALTER [FOREIGN] TABLE` statement head
// rather than the `ALTER [COLUMN]` action of an existing table.
function isStatementHeadWord(masked, word, start) {
  const next = wordAfterText(masked, start + word.length);
  return next === 'TABLE' || next === 'FOREIGN';
}

// True when the DROP at `index` is the subaction of an ALTER [COLUMN] action
// (`ALTER TABLE t ALTER [COLUMN] c DROP NOT NULL|DEFAULT|EXPRESSION|IDENTITY`)
// rather than a table-level DROP [COLUMN] action. The column name is either a
// word (unquoted) or blank (quoted), so walk back over it to the action keyword.
function isAlterColumnSubaction(masked, index) {
  const beforeDrop = wordBeforeText(masked, index);
  if (beforeDrop.word === '') return false; // starts its own action after `,`
  if (beforeDrop.word === 'ALTER') {
    return !isStatementHeadWord(masked, beforeDrop.word, beforeDrop.start);
  }
  if (beforeDrop.word === 'COLUMN') {
    const action = wordBeforeText(masked, beforeDrop.start);
    return action.word === 'ALTER' && !isStatementHeadWord(masked, action.word, action.start);
  }
  const beforeColumn = wordBeforeText(masked, beforeDrop.start);
  if (beforeColumn.word === 'COLUMN') {
    const action = wordBeforeText(masked, beforeColumn.start);
    return action.word === 'ALTER' && !isStatementHeadWord(masked, action.word, action.start);
  }
  return beforeColumn.word === 'ALTER' && !isStatementHeadWord(masked, beforeColumn.word, beforeColumn.start);
}

// The first match of `pattern` in a clause whose keyword acts on a column.
// Clauses outside an ALTER TABLE statement have no column operations.
function columnOperation(clause, pattern, keywordLength, base, sql, verb, inAlterTable) {
  if (!inAlterTable) return null;
  for (const match of clause.matchAll(pattern)) {
    if (isColumnTarget(sql, base + match.index + keywordLength, verb)) return match;
  }
  return null;
}

function findDestructive(sql) {
  const findings = [];
  const lines = sql.split(/\r?\n/);
  // Mask comments and quoted content so a DROP keyword inside them is not a
  // finding, while real DROP statements (including Prisma's generated
  // formatting) still match.
  const masked = maskCommentsAndQuotes(sql);
  const maskedUpper = masked.toUpperCase();

  // Scan the whole masked text rather than each line: a valid statement may put
  // the DROP keyword and the object keyword on separate lines (`DROP\nTABLE`),
  // which a per-line test never matches. Masking preserves newlines, so the
  // reported line is still the line where the DROP starts. Deduplicate per line
  // and kind to keep one finding per statement line.
  const seen = new Set();
  const dropPatterns = [
    [/\bDROP\s+TABLE\b/g, 'DROP TABLE'],
    [/\bDROP\s+COLUMN\b/g, 'DROP COLUMN'],
    // `COLUMN` is optional: `ALTER TABLE "X" DROP [IF EXISTS] "y"`. A DROP
    // that is an ALTER COLUMN subaction (`DROP NOT NULL`, `DROP DEFAULT`, …)
    // is not a table-level action.
    [
      /\bDROP\b/g,
      'DROP COLUMN',
      (index) =>
        startsAlterTableAction(maskedUpper, index) &&
        !isAlterColumnSubaction(maskedUpper, index) &&
        isColumnTarget(sql, index + 4, 'DROP'),
    ],
    [/\bDROP\s+CONSTRAINT\b/g, 'DROP CONSTRAINT'],
  ];
  for (const [pattern, kind, accept] of dropPatterns) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(maskedUpper))) {
      if (accept && !accept(match.index)) continue;
      const line = lineNumberAt(maskedUpper, match.index);
      const key = `${line}:${kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ line, kind, text: lines[line - 1].trim() });
    }
  }

  findClauseFindings(sql, findings);

  return findings;
}

// ADD COLUMN ... NOT NULL without DEFAULT and ALTER COLUMN ... SET NOT NULL —
// evaluate per clause, not per statement: Prisma folds many changes into one
// ALTER TABLE, so a nullable ADD COLUMN, a DROP NOT NULL, and a SET NOT NULL can
// share a statement. Each unsafe clause is reported on its own.
//
// Parse a fully masked copy so keywords only match real SQL: a column named
// "default", a 'default' string literal, a `-- no DEFAULT here` comment, or a
// dollar-quoted body must not look like a default. Masking the copy before
// splitting also prevents an E-string's backslash-escaped quote or a quote
// inside a dollar-quoted body from swallowing the clauses after it. The mask
// preserves offsets, so findings still quote the original SQL.
function findClauseFindings(sql, findings) {
  const bodies = [];
  const maskedSql = maskCommentsAndQuotes(sql, { maskDollarQuoted: true, bodies });
  for (const stmtSpan of splitTopLevelSpans(maskedSql, ';')) {
    const stmt = maskedSql.slice(stmtSpan.start, stmtSpan.end);
    const inAlterTable = isAlterTableStatement(stmt);

    for (const clauseSpan of splitTopLevelSpans(stmt, ',')) {
      const clause = stmt.slice(clauseSpan.start, clauseSpan.end);
      const originalText = (index) =>
        sql
          .slice(stmtSpan.start + clauseSpan.start + index, stmtSpan.start + clauseSpan.end)
          .trim()
          .replace(/\s+/g, ' ');

      const base = stmtSpan.start + clauseSpan.start;
      const addColumn = columnOperation(clause, /\bADD\b/gi, 3, base, sql, 'ADD', inAlterTable);
      if (addColumn) {
        const definition = clause.slice(addColumn.index);
        if (/\bNOT\s+NULL\b/i.test(definition) && !/\bDEFAULT\b/i.test(definition)) {
          findings.push({
            line: null,
            kind: 'ADD COLUMN NOT NULL (no DEFAULT)',
            text: originalText(addColumn.index),
          });
        }
      }

      const alterColumn = columnOperation(clause, /\bALTER\b/gi, 5, base, sql, 'ALTER', inAlterTable);
      if (alterColumn) {
        const definition = clause.slice(alterColumn.index);
        if (/\bSET\s+NOT\s+NULL\b/i.test(definition)) {
          findings.push({
            line: null,
            kind: 'ALTER COLUMN SET NOT NULL',
            text: originalText(alterColumn.index),
          });
        }
      }
    }
  }

  // A DO block, function body or EXECUTE string runs its statements at
  // migration time, so scan each dollar-quoted body and string literal on its
  // own. A dollar-quoted body is already the literal code; a single-quoted
  // literal needs its quote escapes undone first.
  for (const body of bodies) {
    const text = sql.slice(body.start, body.end);
    const code = body.stringLiteral
      ? body.escapes
        ? unescapeE(text)
        : text.replaceAll("''", "'")
      : text;
    findClauseFindings(code, findings);
  }
}

// Undo E'...' escapes: `\'`, `\\`, `''`, and the common `\n`/`\t`/`\r`.
function unescapeE(text) {
  return text.replace(/\\(.)|''/gs, (match, c) =>
    c === undefined ? "'" : ({ n: '\n', t: '\t', r: '\r' })[c] ?? c
  );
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
