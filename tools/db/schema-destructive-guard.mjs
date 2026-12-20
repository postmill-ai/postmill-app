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
 *   - DROP TYPE
 *   - RENAME COLUMN
 *   - RENAME CONSTRAINT
 *   - RENAME TABLE (ALTER TABLE ... RENAME TO)
 *   - ADD COLUMN ... NOT NULL  without a DEFAULT (breaks on existing rows)
 *   - ALTER COLUMN ... SET NOT NULL (breaks on existing NULL rows)
 *
 * It also reports "needs a data pre-check" findings when a statement can fail
 * on existing production data even though it is not immediate data loss:
 *
 *   - CREATE UNIQUE INDEX on an existing table (can fail on duplicates).
 *     Partial unique indexes (`... WHERE ...`) are exempt because PostgreSQL
 *     has no equivalent ALTER TABLE ... ADD CONSTRAINT UNIQUE form; review
 *     their cleanup manually in the migration.
 *   - ALTER COLUMN ... SET DATA TYPE / TYPE on an existing table (can fail on
 *     values that do not cast)
 *   - ALTER TABLE ... ADD [CONSTRAINT ...] FOREIGN KEY on an existing table
 *     (can fail on orphan rows)
 *
 * A table created earlier in the same migration is exempt from the data
 * pre-check findings because it has no existing production rows.
 *
 * A data pre-check finding can be acknowledged per statement with a comment on
 * the line immediately before the statement:
 *
 *   -- schema-guard: data-precheck <reason>
 *   CREATE UNIQUE INDEX ...
 *
 * The reason is required and must be non-empty. An acknowledged finding is
 * reported as acknowledged and does not fail the guard. Use it only when the
 * migration itself deduplicates or cleans orphan rows before the statement, or
 * when the target table is known to be empty. Destructive findings (DROP,
 * RENAME, ADD COLUMN ... NOT NULL without DEFAULT, ALTER COLUMN ... SET NOT
 * NULL) can never be acknowledged this way.
 *
 * Usage:
 *   node tools/db/schema-destructive-guard.mjs --file path/to/pending.sql
 *   cat pending.sql | node tools/db/schema-destructive-guard.mjs
 *   node tools/db/schema-destructive-guard.mjs --file pending.sql --ignore-data-prechecks
 *
 * --ignore-data-prechecks suppresses only the "needs a data pre-check"
 * findings (historical accumulated schema diffs use it; migration files are
 * still scanned with every finding enabled).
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
 * literals (including dollar-quoted ones), or comments do not split. Returns the
 * start/end offsets so callers can slice a masked copy for parsing and the
 * original text for reporting.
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
      if (char === '\n' || char === '\r') inLineComment = false;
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
    if (char === '$') {
      const tag = dollarTagAt(sql, i);
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        i = close === -1 ? sql.length : close + tag[0].length - 1;
        continue;
      }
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

// PostgreSQL scans dollar-quote tags byte by byte: the first character may be an
// ASCII letter, an underscore or ANY non-ASCII code point, and the remaining
// characters may additionally be ASCII digits (`scan.l`: `dolq_start`,
// `dolq_cont`). The non-ASCII range therefore also accepts symbols, emoji,
// combining marks and non-ASCII digits (`$©$`, `$😀$`, `$e\u0301$`, `$٣$`),
// which a `\p{L}\p{N}` class would reject. A tag cannot contain `$`: the closing
// `$` ends it.
const DOLLAR_QUOTE_TAG = /\$(?:[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*)?\$/uy;

// True when the code unit before `index` would continue a PostgreSQL identifier,
// so a `$` there belongs to it rather than opening a dollar quote. Multi-byte
// code points are seen here as their UTF-16 code units, all of which fall inside
// the non-ASCII range.
const IDENTIFIER_BEFORE = /[A-Za-z0-9_$\u0080-\u{10FFFF}]/u;

// The dollar-quote tag starting at `index` (e.g. `$$`, `$tag$`, `$café$`,
// `$©$`), or null when no tagged literal starts there.
function dollarTagAt(sql, index) {
  if (sql[index] !== '$' || IDENTIFIER_BEFORE.test(sql[index - 1] ?? '')) return null;
  // A sticky regex is reused so every `$` in a migration is not re-compiled.
  // Each call resets `lastIndex`, and execution is synchronous.
  DOLLAR_QUOTE_TAG.lastIndex = index;
  return DOLLAR_QUOTE_TAG.exec(sql);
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
      if (char === '\n' || char === '\r') inLineComment = false;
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
    const tag = dollarTagAt(sql, i);
    if (tag) {
      // Dollar-quoted body ($$...$$ / $tag$...$tag$). Its text is kept visible
      // to the DROP checks by default; `maskDollarQuoted` masks it instead for
      // keyword-only scans. Either way, quotes and comment markers inside it
      // must not open a masked region that hides SQL after the body.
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
    if (char === "'" || char === '"') {
      const escapes =
        char === "'" && /[Ee]/.test(sql[i - 1] ?? '') && !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? '');
      // `U&'...'` / `U&"..."` are Unicode-escaped string literals/identifiers;
      // account for their prefix so the whole token is masked as one unit.
      const unicodeEscapePrefix =
        sql[i - 1] === '&' &&
        /[Uu]/.test(sql[i - 2] ?? '') &&
        !/[A-Za-z0-9_$]/.test(sql[i - 3] ?? '');
      const unicodeEscape = char === "'" && unicodeEscapePrefix;
      const unicodeEscapeIdentifier = char === '"' && unicodeEscapePrefix;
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
      if (unicodeEscapeIdentifier) {
        chars[i - 2] = ' ';
        chars[i - 1] = ' ';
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
  while (start > 0 && /[\p{L}\p{N}_$]/u.test(chars[start - 1])) start--;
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

// PostgreSQL scans identifiers byte by byte too (`scan.l`: `ident_start`
// `[A-Za-z\200-\377_]`, `ident_cont` `[A-Za-z\200-\377_0-9$]`), so an unquoted
// name may start with ANY non-ASCII code point - a symbol (`©col`), an emoji or
// a non-ASCII digit (`٣col`) - not only a Unicode letter. A `\p{L}` start class
// would treat those names as non-identifiers and miss them. An ASCII digit may
// not start a name, and `$` may only continue one.
const IDENTIFIER_WORD = /^[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*/u;
const IDENTIFIER_WORD_AT = /[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*/uy;
// Read the full unquoted identifier starting at `index`. PostgreSQL accepts
// arbitrarily long identifier text in a statement (truncating to 63 bytes
// server-side), so a capped scan would split one identifier into a word plus a
// tail that can look like a keyword (e.g. 128 characters followed by `WHERE`).
function identifierWordAt(sql, index) {
  IDENTIFIER_WORD_AT.lastIndex = index;
  const match = IDENTIFIER_WORD_AT.exec(sql);
  return match ? match[0] : null;
}
const IDENTIFIER = /^[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*$/u;
// The same classes for text that may also hold whitespace, dots, a quoted
// identifier or an inheritance `*` (the relation head of an ALTER TABLE).
const RELATION_HEAD_REST = /^[A-Za-z0-9_$.\s"*\u0080-\u{10FFFF}]*$/u;
// Any code unit that can appear in or continue an unquoted identifier. A
// keyword is standalone only when neither neighbour is one: `\b` has ASCII word
// boundaries, so it would read the `drop` in `©drop` or `x$drop` as a DROP.
const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-\u{10FFFF}]/u;

function isStandaloneKeyword(text, index, length) {
  return (
    !IDENTIFIER_CHAR.test(text[index - 1] ?? '') &&
    !IDENTIFIER_CHAR.test(text[index + length] ?? '')
  );
}

// Dollar-quote delimiters are not identifier characters, but their `$` matches
// IDENTIFIER_CHAR. Blank opening and closing delimiters in a copy of the masked
// SQL used for the standalone-keyword check, so a DROP that begins a
// dollar-quoted body (`AS $$DROP TABLE …$$`, `EXECUTE $q$DROP TABLE …$q$`) is
// still a standalone keyword, while a `$` inside an unquoted identifier
// (`foo$drop`) remains part of that name. Offsets are preserved.
function blankDollarQuoteDelimiters(text) {
  const chars = text.split('');
  const scan = (start, end) => {
    let i = start;
    while (i < end) {
      const tag = dollarTagAt(text, i);
      if (!tag || i + tag[0].length > end) {
        i++;
        continue;
      }
      const tagText = tag[0];
      const bodyStart = i + tagText.length;
      const close = text.indexOf(tagText, bodyStart);
      const bodyEnd = close === -1 || close > end ? end : close;
      for (let j = i; j < bodyStart; j++) chars[j] = ' ';
      if (close !== -1 && close < end) {
        for (let j = close; j < close + tagText.length; j++) chars[j] = ' ';
      }
      // The body stays visible to the keyword checks, so keep scanning it for
      // nested dollar-quoted bodies (`EXECUTE $q$DROP TABLE …$q$`).
      scan(bodyStart, bodyEnd);
      i = close !== -1 && close < end ? close + tagText.length : end;
    }
  };
  scan(0, text.length);
  return chars.join('');
}

// The offset just after a double-quoted identifier starting at `quoteAt`,
// including doubled quotes (`"My""Table"`).
function quotedIdentifierEnd(sql, quoteAt) {
  let i = quoteAt + 1;
  while (i < sql.length) {
    if (sql[i] === '"') {
      if (sql[i + 1] === '"') i += 2;
      else return i + 1;
    } else {
      i++;
    }
  }
  return i;
}

// True when `value` is a valid PostgreSQL `UESCAPE` character: a single
// character other than a hex digit, `+`, a quote, or whitespace.
function isValidUescapeValue(value) {
  return Array.from(value).length === 1 && !/[0-9a-fA-F+'"\s]/u.test(value);
}

// Decode a PostgreSQL E'...' string body: backslash escapes (`\b`, `\f`, `\n`,
// `\r`, `\t`, octal `\ooo`, hex `\xhh`, Unicode `\uXXXX`/`\UXXXXXXXX`, and any
// other escaped character literally) plus doubled single quotes. Used for the
// UESCAPE value, which must be validated after decoding.
function decodeEString(text) {
  return decodeEWithMap(text).code;
}

// The offset of the first CR or LF at or after `index` (or `limit`), matching
// PostgreSQL's `--` line-comment terminator (`\n` or `\r`).
function lineCommentEnd(sql, index, limit = sql.length) {
  let i = index;
  while (i < limit && sql[i] !== '\n' && sql[i] !== '\r') i++;
  return i;
}

// Skip whitespace and comments from `start`, reporting whether the skipped
// whitespace contained a newline (PostgreSQL concatenates adjacent string
// constants only when they are separated by a newline).
function skipStringGap(sql, start, limit = sql.length) {
  let i = start;
  let newline = false;
  for (;;) {
    while (i < limit && /\s/.test(sql[i])) {
      if (sql[i] === '\n' || sql[i] === '\r') newline = true;
      i++;
    }
    if (i + 1 < limit && sql.startsWith('--', i)) {
      i += 2;
      while (i < limit && sql[i] !== '\n' && sql[i] !== '\r') i++;
      continue;
    }
    if (i + 1 < limit && sql.startsWith('/*', i)) {
      let nest = 1;
      i += 2;
      while (i < limit && nest > 0) {
        if (i + 1 < limit && sql.startsWith('/*', i)) {
          nest++;
          i += 2;
        } else if (i + 1 < limit && sql.startsWith('*/', i)) {
          nest--;
          i += 2;
        } else {
          if (sql[i] === '\n' || sql[i] === '\r') newline = true;
          i++;
        }
      }
      continue;
    }
    break;
  }
  return { end: i, newline };
}

// Decode a Unicode-escaped quoted string body with `escapeChar` (backslash by
// default, or a custom `UESCAPE` character).
function decodeUnicodeStringBody(raw, escapeChar) {
  return decodeUnicodeEscapesWithMap(raw, escapeChar).code;
}

// Decode a Unicode-escaped quoted identifier body (`U&"..."`) with `escapeChar`
// (backslash by default, or a custom `UESCAPE` character). Uses the same escape
// decoder as string literals, with doubled double-quotes instead of single
// quotes.
function decodeUnicodeIdentifierBody(raw, escapeChar) {
  return decodeUnicodeEscapesWithMap(raw, escapeChar, '"').code;
}

// Read a single PostgreSQL string constant token starting at `start` — `'...'`,
// `N'...'`, `E'...'`, `U&'...'` (including its own optional `UESCAPE` clause)
// or a dollar-quoted `$$...$$`/`$tag$...$tag$` — returning its decoded value
// and the offset just past the token, or null when it is not closed.
function readUescapeStringToken(sql, start, limit = sql.length) {
  const char = sql[start];
  const next = start + 1 < limit ? sql[start + 1] : undefined;
  const escapePrefix = (char === 'E' || char === 'e') && next === "'";
  const nationalPrefix = (char === 'N' || char === 'n') && next === "'";
  if (char === "'" || escapePrefix || nationalPrefix) {
    const escapes = escapePrefix;
    const bodyStart = start + (escapePrefix || nationalPrefix ? 2 : 1);
    let j = bodyStart;
    let closed = false;
    while (j < limit) {
      if (escapes && sql[j] === '\\') j += 2;
      else if (sql[j] === "'") {
        if (j + 1 < limit && sql[j + 1] === "'") j += 2;
        else {
          j++;
          closed = true;
          break;
        }
      } else j++;
    }
    if (!closed || j > limit) return null;
    const body = sql.slice(bodyStart, j - 1);
    return { value: escapes ? decodeEString(body) : body.replaceAll("''", "'"), end: j };
  }
  if (
    (char === 'U' || char === 'u') &&
    next === '&' &&
    start + 2 < limit &&
    sql[start + 2] === "'"
  ) {
    let raw = '';
    let j = start + 3;
    let closed = false;
    while (j < limit) {
      if (sql[j] === "'") {
        if (j + 1 < limit && sql[j + 1] === "'") {
          raw += "''";
          j += 2;
        } else {
          j++;
          closed = true;
          break;
        }
      } else {
        raw += sql[j];
        j++;
      }
    }
    if (!closed) return null;
    let end = j;
    let escapeChar = '\\';
    // A U& string constant may carry its own UESCAPE clause; use the same
    // clause reader as identifiers, COLLATE names and EXECUTE fragments.
    const clause = unicodeEscapeClauseAfter(sql, end, limit);
    if (clause && clause.escapeChar) {
      escapeChar = clause.escapeChar;
      end = clause.end;
    }
    return { value: decodeUnicodeStringBody(raw, escapeChar), end };
  }
  const tag = dollarTagAt(sql, start);
  if (tag) {
    const close = sql.indexOf(tag[0], start + tag[0].length);
    if (close === -1 || close + tag[0].length > limit) return null;
    return { value: sql.slice(start + tag[0].length, close), end: close + tag[0].length };
  }
  return null;
}

// Read a PostgreSQL Sconst starting at `start` (`'...'`, `N'...'`, `E'...'`,
// `U&'...'`, `$$...$$` or `$tag$...$tag$`), including adjacent string constants
// separated by whitespace with a newline, returning its decoded value and end
// offset, or null when it is not a closed string constant.
function readUescapeString(sql, start, limit = sql.length) {
  const first = readUescapeStringToken(sql, start, limit);
  if (!first) return null;
  let value = first.value;
  let end = first.end;
  for (;;) {
    const gap = skipStringGap(sql, end, limit);
    if (!gap.newline || gap.end >= limit) break;
    const next = readUescapeStringToken(sql, gap.end, limit);
    if (!next) break;
    value += next.value;
    end = next.end;
  }
  return { value, end };
}
// The offset just after a PostgreSQL Unicode-escaped quoted identifier
// `U&"..."` (with an optional `UESCAPE '...'` clause) at `index`, or -1 when
// no such identifier starts there. The clause is part of the same identifier
// token, just as PostgreSQL's parser consumes it after UIDENT.
function unicodeEscapedIdentifierEnd(sql, index) {
  if (
    (sql[index] !== 'U' && sql[index] !== 'u') ||
    sql[index + 1] !== '&' ||
    sql[index + 2] !== '"' ||
    (index > 0 && IDENTIFIER_CHAR.test(sql[index - 1] ?? ''))
  ) {
    return -1;
  }
  const end = quotedIdentifierEnd(sql, index + 2);
  const clause = unicodeEscapeClauseAfter(sql, end);
  return clause && clause.escapeChar ? clause.end : end;
}

// The next token at or after `index` in the original SQL, skipping whitespace
// and comments: `"` for a quoted identifier (consumed whole), including its
// Unicode-escaped `U&"..."` form, an upper-cased word, or the next character.
// Reads the original text because masking blanks quoted identifiers, which
// would make `ADD "y" "Enum" NOT NULL` look like `ADD NOT NULL`. PostgreSQL
// identifiers may contain non-ASCII characters, so the word pattern is
// Unicode-aware (`RENAME café TO …`, `DROP ©col`).
function tokenAt(sql, index) {
  let i = index;
  for (;;) {
    while (i < sql.length && /\s/.test(sql[i])) i++;
    if (sql.startsWith('--', i)) {
      i = lineCommentEnd(sql, i);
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
  const start = i;
  const unicodeEnd = unicodeEscapedIdentifierEnd(sql, i);
  if (unicodeEnd !== -1) return { token: '"', start, end: unicodeEnd };
  if (sql[i] === '"') {
    // A quoted identifier is one token; return its end so a caller can read the
    // token that follows it (`RENAME "a" TO "b"`).
    return { token: '"', start, end: quotedIdentifierEnd(sql, i) };
  }
  const word = identifierWordAt(sql, i);
  return word
    ? { token: word.toUpperCase(), start, end: i + word.length }
    : { token: sql[i] ?? '', start, end: i + 1 };
}

// True when `token` is an identifier: a quoted identifier or a word (PostgreSQL
// keywords are identifiers in the action operand position too).
function isIdentifierToken(token) {
  return token === '"' || IDENTIFIER.test(token);
}

// The normalized name of the identifier token at `token`: unquoted names fold
// only ASCII letters to lowercase (as PostgreSQL does, leaving non-ASCII code
// points unchanged) while quoted names keep their case with doubled quotes
// undone. Unicode-escaped quoted identifiers (`U&"..."`, with an optional
// `UESCAPE` clause) are decoded to the name PostgreSQL sees so CREATE/ALTER/
// INDEX statements agree on the same relation key.
function normalizedIdentifier(sql, token) {
  if (token.token === '"') {
    const rawStart = token.start;
    if (
      (sql[rawStart] === 'U' || sql[rawStart] === 'u') &&
      sql[rawStart + 1] === '&' &&
      sql[rawStart + 2] === '"'
    ) {
      const quoteStart = rawStart + 2;
      const quoteEnd = quotedIdentifierEnd(sql, quoteStart);
      const rawBody = sql.slice(quoteStart + 1, Math.max(quoteStart + 1, quoteEnd - 1));
      const clause = unicodeEscapeClauseAfter(sql, quoteEnd, token.end);
      const escapeChar = clause?.escapeChar ?? '\\';
      return decodeUnicodeIdentifierBody(rawBody, escapeChar);
    }
    const raw = sql.slice(token.start, token.end);
    return raw.slice(1, -1).replaceAll('""', '"');
  }
  const raw = sql.slice(token.start, token.end);
  return raw.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

// Skip an optional `IF [NOT] EXISTS` clause at `index`, returning the offset of
// the following token.
function skipIfExistsClause(sql, index) {
  let token = tokenAt(sql, index);
  if (token.token !== 'IF') return index;
  let next = tokenAt(sql, token.end);
  if (next.token === 'NOT') next = tokenAt(sql, next.end);
  if (next.token !== 'EXISTS') return index;
  return next.end;
}

// One identifier segment of a possibly schema-qualified relation name at
// `index`. tokenAt consumes `U&"..."` (and its optional UESCAPE clause) as one
// quoted identifier token starting at `U`; normalizedIdentifier decodes it so
// relation matching uses PostgreSQL's actual name.
function relationSegmentAt(sql, index) {
  const token = tokenAt(sql, index);
  if (!isIdentifierToken(token.token)) return null;
  if (token.token === 'U' && tokenAt(sql, token.end).token === '&') return null;
  return { parts: [normalizedIdentifier(sql, token)], end: token.end };
}

// Parse a possibly schema-qualified relation name at `index` in the original
// SQL. Returns its normalized identifier segments and the offset after it.
function relationNameAt(sql, index) {
  const first = relationSegmentAt(sql, index);
  if (!first) return null;
  const parts = [...first.parts];
  let end = first.end;
  for (;;) {
    const dot = tokenAt(sql, end);
    if (dot.token !== '.') break;
    const segment = relationSegmentAt(sql, dot.end);
    if (!segment) return null;
    parts.push(...segment.parts);
    end = segment.end;
  }
  return { parts, end };
}

// Parse the comma-separated target list of a `DROP TABLE` whose keyword starts
// at `index`; returns null when the list cannot be parsed.
function dropTableTargetsAt(sql, index, keywordLength) {
  let cursor = skipIfExistsClause(sql, index + keywordLength);
  const targets = [];
  for (;;) {
    const name = relationNameAt(sql, cursor);
    if (!name) return null;
    targets.push(name.parts);
    const next = tokenAt(sql, name.end);
    if (next.token !== ',') break;
    cursor = next.end;
  }
  return targets.length > 0 ? targets : null;
}

// Keys of the live temporary tables denoted by `parts`. An unqualified TEMP
// table can also be dropped through its `pg_temp` schema qualifier, and a
// `pg_temp`-qualified reference names the same relation as the unqualified one.
function matchingTemporaryTableKeys(parts, liveTemporaryTables) {
  const keys = new Set();
  const add = (candidate) => {
    const key = JSON.stringify(candidate);
    if (liveTemporaryTables.has(key)) keys.add(key);
  };
  add(parts);
  if (parts.length === 2 && parts[0] === 'pg_temp') add([parts[1]]);
  if (parts.length === 1) add(['pg_temp', parts[0]]);
  return keys;
}

// Collect `CREATE [GLOBAL|LOCAL] [TEMP|TEMPORARY] TABLE`, `DROP TABLE` and
// `DISCARD TEMP|TEMPORARY|ALL` events in executable masked SQL, in source
// order. Comments, quoted strings and quoted identifiers are already blanked in
// `maskedScope`.
function collectTempTableEvents(maskedScope, scan = maskQuotedIdentifiers(maskedScope)) {
  const events = [];
  const createPattern =
    /\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP|TEMPORARY)\s+TABLE\b/gi;
  let match;
  while ((match = createPattern.exec(scan))) {
    if (!isStandaloneKeyword(scan, match.index, match[0].length)) continue;
    events.push({ kind: 'CREATE', index: match.index, length: match[0].length });
  }
  const dropPattern = /\bDROP\s+TABLE\b/gi;
  while ((match = dropPattern.exec(scan))) {
    if (!isStandaloneKeyword(scan, match.index, match[0].length)) continue;
    events.push({ kind: 'DROP', index: match.index, length: match[0].length });
  }
  const discardPattern = /\bDISCARD\s+(?:TEMP(?:ORARY)?|ALL)\b/gi;
  while ((match = discardPattern.exec(scan))) {
    if (!isStandaloneKeyword(scan, match.index, match[0].length)) continue;
    events.push({ kind: 'DISCARD', index: match.index, length: match[0].length });
  }
  events.sort((a, b) => a.index - b.index);
  return events;
}

// Apply one executable temporary-table event. `source` is the original SQL the
// offsets refer to, `sourceOffset` shifts `event.index` into it, and `scan` is
// the masked copy used for clause checks.
function applyTempTableEvent(
  source,
  sourceOffset,
  scan,
  event,
  { liveTemporaryTables, onCommitDropTables, exemptTemporaryDrops, allowExempt, allowCreate }
) {
  const keywordStart = sourceOffset + event.index;
  if (event.kind === 'DISCARD') {
    // DISCARD TEMP/TEMPORARY/ALL removes every session-local temporary relation.
    liveTemporaryTables.clear();
    onCommitDropTables?.clear();
    return;
  }
  if (event.kind === 'CREATE') {
    if (!allowCreate) return;
    const afterClause = skipIfExistsClause(source, keywordStart + event.length);
    const name = relationNameAt(source, afterClause);
    if (name) {
      const key = JSON.stringify(name.parts);
      liveTemporaryTables.add(key);
      const statementEnd = scan.indexOf(';', event.index);
      const statement = scan.slice(
        event.index,
        statementEnd === -1 ? scan.length : statementEnd
      );
      if (onCommitDropTables && /\bON\s+COMMIT\s+DROP\b/i.test(statement)) {
        onCommitDropTables.add(key);
      }
    }
    return;
  }
  const targets = dropTableTargetsAt(source, keywordStart, event.length);
  if (!targets) {
    // An unparseable target list might consume any live temporary relation;
    // clear the set so a later drop is checked conservatively.
    liveTemporaryTables.clear();
    onCommitDropTables?.clear();
    return;
  }
  const matchedKeys = targets.map((parts) =>
    matchingTemporaryTableKeys(parts, liveTemporaryTables)
  );
  const allTemporary = matchedKeys.every((keys) => keys.size > 0);
  for (const keys of matchedKeys) {
    for (const key of keys) {
      liveTemporaryTables.delete(key);
      onCommitDropTables?.delete(key);
    }
  }
  if (allowExempt && allTemporary) exemptTemporaryDrops.add(keywordStart);
}

// Apply executable CREATE/DROP TABLE events to the live temporary-table set in
// statement order. `source` is the text the offsets refer to, shifted by
// `sourceOffset`; `exemptTemporaryDrops` collects top-level drop offsets when
// `allowExempt` is true and every target is a temporary table that was created
// earlier and is still live. A consumed temporary name leaves the set, so a
// second drop of the same name stays flagged.
function applyTempTableEvents(
  source,
  sourceOffset,
  maskedScope,
  { liveTemporaryTables, onCommitDropTables, exemptTemporaryDrops, allowExempt, allowCreate = true }
) {
  const scan = maskQuotedIdentifiers(maskedScope);
  for (const event of collectTempTableEvents(maskedScope, scan)) {
    applyTempTableEvent(source, sourceOffset, scan, event, {
      liveTemporaryTables,
      onCommitDropTables,
      exemptTemporaryDrops,
      allowExempt,
      allowCreate,
    });
  }
}

// Decode the text of an executable code body.
function decodeCodeBody(sql, body) {
  const text = sql.slice(body.start, body.end);
  if (!body.stringLiteral) return text;
  return decodeStringBodyWithMap(text, body).code;
}

// Find the `END` that closes a SQL-standard `BEGIN ATOMIC` body starting at
// `bodyStart`, balancing nested `CASE ... END` expressions and any nested
// `BEGIN ATOMIC`. Returns the offset after the closing `END`, or null when no
// balanced end is found.
function findSqlStandardBodyEnd(scan, bodyStart, readWord) {
  let depth = 1;
  let i = bodyStart;
  while (i < scan.length) {
    const word = readWord(i);
    if (!word) {
      i++;
      continue;
    }
    if (word.text === 'CASE') {
      depth++;
    } else if (word.text === 'BEGIN') {
      let j = word.end;
      while (j < scan.length && /\s/.test(scan[j])) j++;
      const next = readWord(j);
      if (next && next.text === 'ATOMIC') depth++;
    } else if (word.text === 'END') {
      depth--;
      if (depth === 0) return word.end;
    }
    i = word.end;
  }
  return null;
}

// Mask the bodies of SQL-standard `BEGIN ATOMIC ... END` function and
// procedure definitions in a masked scan copy. The body statements are stored
// in pg_proc rather than executed by the migration, so they must not register
// temporary tables or contribute drop exemptions. Offsets and newlines stay
// aligned with the original SQL.
function maskSqlStandardFunctionBodies(masked) {
  const scan = maskQuotedIdentifiers(masked);
  const chars = masked.split('');
  const readWord = (index) => {
    if (IDENTIFIER_CHAR.test(scan[index - 1] ?? '')) return null;
    const match = IDENTIFIER_WORD.exec(scan.slice(index, index + 128));
    return match
      ? { text: match[0].toUpperCase(), end: index + match[0].length }
      : null;
  };
  let i = 0;
  let statementStart = 0;
  while (i < scan.length) {
    if (scan[i] === ';') {
      statementStart = i + 1;
      i++;
      continue;
    }
    const word = readWord(i);
    if (!word) {
      i++;
      continue;
    }
    if (word.text === 'BEGIN') {
      let j = word.end;
      while (j < scan.length && /\s/.test(scan[j])) j++;
      const next = readWord(j);
      const header = scan.slice(statementStart, i);
      if (
        next &&
        next.text === 'ATOMIC' &&
        /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:PROCEDURAL\s+)?(?:FUNCTION|PROCEDURE)\b/i.test(
          header
        )
      ) {
        const bodyStart = next.end;
        const end = findSqlStandardBodyEnd(scan, bodyStart, readWord);
        const maskEnd = end ?? scan.length;
        for (let k = bodyStart; k < maskEnd; k++) {
          if (masked[k] !== '\n') chars[k] = ' ';
        }
        i = maskEnd;
        continue;
      }
    }
    i = word.end;
  }
  return chars.join('');
}

// Offsets of top-level DROP TABLE statements that only drop session-local
// temporary tables created earlier in the same migration. Evaluate executable
// statements in order: comments, non-executed strings and function bodies are
// masked out, CREATE FUNCTION bodies are not executed by the migration and are
// ignored, and a DO block contributes the temporary tables it creates. Drops
// inside code bodies stay flagged conservatively.
function findTemporaryTableDropExemptions(sql) {
  const exemptTemporaryDrops = new Set();
  const liveTemporaryTables = new Set();
  const onCommitDropTables = new Set();
  let transaction = null;

  const snapshotState = () => ({
    tables: new Set(liveTemporaryTables),
    onCommitDrop: new Set(onCommitDropTables),
  });
  const restoreState = (snapshot) => {
    liveTemporaryTables.clear();
    for (const key of snapshot.tables) liveTemporaryTables.add(key);
    onCommitDropTables.clear();
    for (const key of snapshot.onCommitDrop) onCommitDropTables.add(key);
  };
  // Outside an explicit transaction each top-level statement runs in its own
  // implicit transaction, so an ON COMMIT DROP temporary table created by that
  // statement is gone before the next statement starts.
  const settleImplicitTransaction = () => {
    if (transaction) return;
    for (const key of onCommitDropTables) liveTemporaryTables.delete(key);
    onCommitDropTables.clear();
  };
  const identifierAfter = (text, pattern) => {
    const match = pattern.exec(text);
    if (!match) return { matched: false, name: null };
    const token = tokenAt(text, match[0].length);
    if (!isIdentifierToken(token.token)) return { matched: true, name: null };
    return { matched: true, name: normalizedIdentifier(text, token) };
  };

  const { masked, bodies } = maskForRenameScan(sql, false);
  const tempScan = maskSqlStandardFunctionBodies(masked);
  for (const span of splitTopLevelSpans(tempScan, ';')) {
    const stmtMasked = tempScan.slice(span.start, span.end);
    const scannable = maskQuotedIdentifiers(stmtMasked);

    // Track explicit transaction/savepoint boundaries so a rolled-back
    // temporary table is not treated as live after the rollback.
    if (/^\s*(?:BEGIN\b|START\s+TRANSACTION\b)/i.test(stmtMasked)) {
      if (!transaction) {
        transaction = { baseline: snapshotState(), savepoints: [] };
      }
      continue;
    }
    if (/^\s*(?:COMMIT|END)\b/i.test(stmtMasked)) {
      // COMMIT drops ON COMMIT DROP temporary tables; ordinary temporary tables
      // survive. Without an explicit transaction an ON COMMIT DROP table is also
      // gone when its statement's implicit transaction ends.
      for (const key of onCommitDropTables) liveTemporaryTables.delete(key);
      onCommitDropTables.clear();
      transaction = null;
      continue;
    }
    const rollbackTo = identifierAfter(
      stmtMasked,
      /^\s*ROLLBACK(?:\s+(?:WORK|TRANSACTION))?\s+TO\s+(?:SAVEPOINT\s+)?/i
    );
    if (rollbackTo.matched) {
      if (transaction && rollbackTo.name) {
        const index = transaction.savepoints.findIndex(
          (savepoint) => savepoint.name === rollbackTo.name
        );
        if (index === -1) {
          liveTemporaryTables.clear();
          onCommitDropTables.clear();
        } else {
          restoreState(transaction.savepoints[index].snapshot);
          transaction.savepoints.splice(index + 1);
        }
      } else {
        liveTemporaryTables.clear();
        onCommitDropTables.clear();
      }
      continue;
    }
    const release = identifierAfter(
      stmtMasked,
      /^\s*RELEASE\s+(?:SAVEPOINT\s+)?/i
    );
    if (release.matched) {
      if (transaction && release.name) {
        const index = transaction.savepoints.findIndex(
          (savepoint) => savepoint.name === release.name
        );
        if (index !== -1) transaction.savepoints.splice(index);
      }
      continue;
    }
    const savepoint = identifierAfter(stmtMasked, /^\s*SAVEPOINT\s+/i);
    if (savepoint.matched) {
      if (transaction && savepoint.name) {
        const index = transaction.savepoints.findIndex(
          (entry) => entry.name === savepoint.name
        );
        if (index !== -1) transaction.savepoints.splice(index);
        transaction.savepoints.push({
          name: savepoint.name,
          snapshot: snapshotState(),
        });
      }
      continue;
    }
    if (/^\s*(?:ROLLBACK|ABORT)\b/i.test(stmtMasked)) {
      if (transaction) {
        restoreState(transaction.baseline);
        transaction = null;
      } else {
        liveTemporaryTables.clear();
        onCommitDropTables.clear();
      }
      continue;
    }

    if (/^\s*DISCARD\s+(?:TEMP(?:ORARY)?|ALL)\b/i.test(scannable)) {
      // DISCARD TEMP/TEMPORARY/ALL drops every session-local temporary relation.
      liveTemporaryTables.clear();
      onCommitDropTables.clear();
      continue;
    }
    if (/^\s*DO\b/i.test(scannable)) {
      for (const body of bodies) {
        if (body.start < span.start || body.end > span.end) continue;
        if (body.unresolvedEscapeClause) {
          // A U& DO body whose UESCAPE clause cannot be decoded might contain
          // a DROP or DISCARD that changes the live temporary-table set.
          liveTemporaryTables.clear();
          onCommitDropTables.clear();
          continue;
        }
        const code = decodeCodeBody(sql, body);
        if (code.length === 0) continue;
        const nested = maskForRenameScan(code, true);
        const nestedTempScan = maskSqlStandardFunctionBodies(nested.masked);
        // A conditional or dynamic DO body may not create a temporary table on
        // every path; keep drops conservative by not registering its CREATEs.
        const flowControl =
          /\b(?:IF|ELSIF|ELSE|CASE|WHEN|LOOP|FOR|FOREACH|WHILE|EXCEPTION|RETURN|RAISE|EXECUTE|PERFORM)\b/i;
        const ambiguous = flowControl.test(maskQuotedIdentifiers(nestedTempScan));
        const mainScan = maskQuotedIdentifiers(nestedTempScan);
        const queued = collectTempTableEvents(nestedTempScan, mainScan).map((event) => ({
          order: event.index,
          source: code,
          sourceOffset: 0,
          scan: mainScan,
          event,
          allowCreate: !ambiguous,
        }));
        // Dynamic EXECUTE command strings run at migration time too: apply their
        // resolved DROP/DISCARD events to the live temporary tables (consuming
        // dropped names) and conservatively clear the set for bit-constructed
        // or variable expressions we cannot resolve.
        for (const inner of nested.bodies) {
          let bodyCode;
          let orderForEvent;
          if (inner.synthetic) {
            bodyCode = inner.code;
            const map = inner.map;
            orderForEvent = (index) =>
              map && map.length > 0
                ? map[Math.min(index, map.length - 1)]
                : inner.end ?? code.length;
            if (inner.unresolved || inner.hasPlaceholder) {
              queued.push({
                order: inner.start ?? orderForEvent(0),
                clear: true,
              });
            }
          } else {
            bodyCode = decodeCodeBody(code, inner);
            orderForEvent = (index) => inner.start + index;
          }
          if (!bodyCode || bodyCode.trim().length === 0) continue;
          const maskedBody = maskForRenameScan(bodyCode, false).masked;
          const bodyScan = maskQuotedIdentifiers(maskedBody);
          for (const event of collectTempTableEvents(maskedBody, bodyScan)) {
            queued.push({
              order: orderForEvent(event.index),
              source: bodyCode,
              sourceOffset: 0,
              scan: bodyScan,
              event,
              allowCreate: false,
            });
          }
        }
        queued.sort((a, b) => a.order - b.order);
        for (const item of queued) {
          if (item.clear) {
            liveTemporaryTables.clear();
            onCommitDropTables.clear();
            continue;
          }
          applyTempTableEvent(item.source, item.sourceOffset, item.scan, item.event, {
            liveTemporaryTables,
            onCommitDropTables,
            exemptTemporaryDrops,
            allowExempt: false,
            allowCreate: item.allowCreate,
          });
        }
      }
      settleImplicitTransaction();
      continue;
    }
    applyTempTableEvents(sql, span.start, stmtMasked, {
      liveTemporaryTables,
      onCommitDropTables,
      exemptTemporaryDrops,
      allowExempt: true,
    });
    settleImplicitTransaction();
  }
  return exemptTemporaryDrops;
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
  // Use the Unicode-aware identifier test rather than an ASCII first-letter
  // check: an unquoted column may start with any letter PostgreSQL accepts
  // (`DROP école`), and `tokenAt` upper-cases the word first.
  return isIdentifierToken(token) && !NON_COLUMN_ACTION[verb].has(token);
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
  return /,\s*$/.test(rest) || RELATION_HEAD_REST.test(rest);
}

// Skip whitespace and comments from `index`, returning the next significant
// offset. Used to spot a function call whose name and `(` are separated by
// whitespace or a comment.
function skipWhitespaceAndComments(sql, index, limit = sql.length) {
  let i = index;
  for (;;) {
    while (i < limit && /\s/.test(sql[i])) i++;
    if (i < limit && sql[i] === '-' && sql[i + 1] === '-') {
      // PostgreSQL ends a `--` line comment at either a CR or an LF, so stop
      // at the first one and let the whitespace loop resume after it.
      i += 2;
      while (i < limit && sql[i] !== '\n' && sql[i] !== '\r') i++;
    } else if (
      i + 1 < limit &&
      sql[i] === '/' &&
      sql[i + 1] === '*'
    ) {
      let nest = 1;
      i += 2;
      while (i < limit && nest > 0) {
        if (i + 1 < limit && sql[i] === '/' && sql[i + 1] === '*') {
          nest++;
          i += 2;
        } else if (i + 1 < limit && sql[i] === '*' && sql[i + 1] === '/') {
          nest--;
          i += 2;
        } else {
          i++;
        }
      }
    } else {
      return i;
    }
  }
}

// The offset just after a quoted literal/identifier, dollar-quoted body or
// comment starting at `index`, or -1 when `index` does not start one. This is
// deliberately offset-preserving: callers only need to jump over text so that
// punctuation inside it is not mistaken for expression syntax.
function skipQuotedOrComment(sql, index) {
  const char = sql[index];
  const next = sql[index + 1];
  if (char === '-' && next === '-') {
    return lineCommentEnd(sql, index);
  }
  if (char === '/' && next === '*') {
    let nest = 1;
    let i = index + 2;
    while (i < sql.length && nest > 0) {
      if (sql.startsWith('/*', i)) {
        nest++;
        i += 2;
      } else if (sql.startsWith('*/', i)) {
        nest--;
        i += 2;
      } else {
        i++;
      }
    }
    return i;
  }
  if (char === "'") {
    const escapes =
      /[Ee]/.test(sql[index - 1] ?? '') && !/[\p{L}\p{N}_$]/u.test(sql[index - 2] ?? '');
    let i = index + 1;
    while (i < sql.length) {
      if (escapes && sql[i] === '\\') i += 2;
      else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
      else if (sql[i] === "'") return i + 1;
      else i++;
    }
    return sql.length;
  }
  if (char === '"') {
    let i = index + 1;
    while (i < sql.length) {
      if (sql[i] === '"') {
        if (sql[i + 1] === '"') i += 2;
        else return i + 1;
      } else {
        i++;
      }
    }
    return sql.length;
  }
  const tag = dollarTagAt(sql, index);
  if (tag) {
    const close = sql.indexOf(tag[0], index + tag[0].length);
    return close === -1 ? sql.length : close + tag[0].length;
  }
  return -1;
}

// The offset just after the `)` that closes the `(` at `openIndex`, skipping
// parentheses inside strings, comments and dollar-quoted bodies.
function matchingParenEnd(sql, openIndex) {
  let depth = 0;
  let i = openIndex;
  while (i < sql.length) {
    const skip = skipQuotedOrComment(sql, i);
    if (skip !== -1) {
      i = skip;
      continue;
    }
    if (sql[i] === '(') {
      depth++;
    } else if (sql[i] === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return sql.length;
}

// Split the arguments between `start` and `end` (the inside of a call's
// parentheses) on top-level commas, leaving nested calls and literals intact.
function splitArgumentSpans(sql, start, end) {
  const spans = [];
  let spanStart = start;
  let depth = 0;
  let i = start;
  while (i < end) {
    const skip = skipQuotedOrComment(sql, i);
    if (skip !== -1) {
      i = Math.min(skip, end);
      continue;
    }
    if (sql[i] === '(') {
      depth++;
    } else if (sql[i] === ')') {
      if (depth > 0) depth--;
    } else if (sql[i] === ',' && depth === 0) {
      spans.push({ start: spanStart, end: i });
      spanStart = i + 1;
    }
    i++;
  }
  spans.push({ start: spanStart, end });
  return spans;
}

// Read a double-quoted identifier starting at `start`, undoing doubled-quote
// escapes. Returns { name, end } or null when the identifier is not closed
// within `limit`. Used to recognize quoted schema/function qualifiers of a
// call (`"pg_catalog".format(...)`, `pg_catalog."format"(...)`).
function readQuotedIdentifierName(sql, start, limit) {
  if (sql[start] !== '"') return null;
  let name = '';
  let i = start + 1;
  while (i < limit) {
    if (sql[i] === '"') {
      if (sql[i + 1] === '"') {
        name += '"';
        i += 2;
      } else {
        return { name, end: i + 1 };
      }
    } else {
      name += sql[i];
      i++;
    }
  }
  return null;
}

// Read a PostgreSQL Unicode-escaped quoted identifier (`U&"..."`, with an
// optional `UESCAPE '...'` clause) starting at `start`, decoding its escapes
// for comparison with function names. Returns { name, end } or null when the
// identifier is not closed within `limit`.
function readUnicodeQuotedIdentifierName(sql, start, limit) {
  if (
    (sql[start] !== 'U' && sql[start] !== 'u') ||
    sql[start + 1] !== '&' ||
    sql[start + 2] !== '"'
  ) {
    return null;
  }
  let raw = '';
  let i = start + 3;
  let closed = false;
  while (i < limit) {
    if (sql[i] === '"') {
      if (i + 1 < limit && sql[i + 1] === '"') {
        raw += '""';
        i += 2;
      } else {
        i++;
        closed = true;
        break;
      }
    } else {
      raw += sql[i];
      i++;
    }
  }
  if (!closed) return null;

  let escapeChar = '\\';
  const clause = unicodeEscapeClauseAfter(sql, i, limit);
  if (clause && clause.escapeChar) {
    escapeChar = clause.escapeChar;
    i = clause.end;
  }
  return { name: decodeUnicodeIdentifierBody(raw, escapeChar), end: i };
}

// Parse a possibly schema-qualified function name starting at `start`, where
// each dot-separated segment is an unquoted, double-quoted, or Unicode-escaped
// quoted identifier. Returns the final segment's unescaped name and the offset
// just after it, or null when no identifier starts at `start`.
function readQualifiedFunctionName(sql, start, limit) {
  const readSegment = (at) => {
    if (at >= limit) return null;
    if (sql[at] === '"') return readQuotedIdentifierName(sql, at, limit);
    const unicode = readUnicodeQuotedIdentifierName(sql, at, limit);
    if (unicode) return unicode;
    const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(
      sql.slice(at, Math.min(limit, at + 128))
    );
    return word ? { name: word[0], end: at + word[0].length } : null;
  };
  const first = readSegment(start);
  if (!first) return null;
  let name = first.name;
  let end = first.end;
  for (;;) {
    const dot = skipWhitespaceAndComments(sql, end);
    if (dot >= limit || sql[dot] !== '.') break;
    const segmentStart = skipWhitespaceAndComments(sql, dot + 1);
    if (segmentStart >= limit) break;
    const segment = readSegment(segmentStart);
    if (!segment) break;
    name = segment.name;
    end = segment.end;
  }
  return { name, end };
}

// Skip a PostgreSQL type name after a `::` cast operator (from `index`, just
// after the `::`). A cast's type is expression syntax, not a run-time value: if
// its words were collected as a pending identifier they would be flattened to
// an ` x ` placeholder and split literals that PostgreSQL concatenates directly
// (`'ALTER TABLE x RENA'::text || 'ME TO y'`). Handles schema-qualified and
// quoted names, multi-word built-ins, type modifiers, and array suffixes.
function skipCastType(sql, index, limit = sql.length) {
  let i = skipWhitespaceAndComments(sql, index, limit);
  const readName = () => {
    if (i >= limit) return null;
    if (sql[i] === '"') {
      const start = i;
      i++;
      while (i < limit) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') i += 2;
          else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      return { text: sql.slice(start, i), quoted: true };
    }
    const word = /^[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*/u.exec(
      sql.slice(i, limit)
    );
    if (!word) return null;
    i += word[0].length;
    return { text: word[0], quoted: false };
  };
  const first = readName();
  if (!first) return Math.max(index, i);
  let baseName = first.quoted ? null : first.text.toUpperCase();

  // Schema-qualified type name (`pg_catalog.text`, `"S"."T"`).
  for (;;) {
    const dot = skipWhitespaceAndComments(sql, i, limit);
    if (dot >= limit || sql[dot] !== '.') break;
    const saved = i;
    i = skipWhitespaceAndComments(sql, dot + 1, limit);
    const part = readName();
    if (!part) {
      i = saved;
      break;
    }
    if (part.quoted) baseName = null;
  }

  const peekWord = (from) => {
    const at = skipWhitespaceAndComments(sql, from, limit);
    const word = /^[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*/u.exec(
      sql.slice(at, limit)
    );
    return word ? { at, end: at + word[0].length, upper: word[0].toUpperCase() } : null;
  };
  const eatWord = (upper) => {
    const token = peekWord(i);
    if (token && token.upper === upper) {
      i = token.end;
      return true;
    }
    return false;
  };
  const eatModifier = () => {
    const at = skipWhitespaceAndComments(sql, i, limit);
    if (at >= limit || sql[at] !== '(') return false;
    i = Math.min(matchingParenEnd(sql, at), limit);
    return true;
  };

  if (baseName === 'DOUBLE') {
    eatWord('PRECISION');
  } else if (baseName === 'NATIONAL') {
    if (eatWord('CHARACTER') || eatWord('CHAR')) eatWord('VARYING');
  } else if (baseName === 'CHARACTER' || baseName === 'CHAR' || baseName === 'BIT') {
    eatWord('VARYING');
  } else if (baseName === 'NCHAR') {
    eatWord('VARYING');
  }

  eatModifier();
  if (baseName === 'TIME' || baseName === 'TIMESTAMP') {
    const token = peekWord(i);
    if (token && (token.upper === 'WITH' || token.upper === 'WITHOUT')) {
      const saved = i;
      i = token.end;
      if (!(eatWord('TIME') && eatWord('ZONE'))) i = saved;
    }
  } else if (baseName === 'INTERVAL') {
    for (;;) {
      const token = peekWord(i);
      if (
        token &&
        ['YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'TO'].includes(token.upper)
      ) {
        i = token.end;
      } else if (!eatModifier()) {
        break;
      }
    }
  }

  // Array type suffix (`text[]`, `integer[][]`).
  for (;;) {
    const at = skipWhitespaceAndComments(sql, i, limit);
    if (at >= limit || sql[at] !== '[') break;
    const close = sql.indexOf(']', at + 1);
    if (close === -1 || close >= limit) break;
    i = close + 1;
  }

  return Math.max(index, i);
}

// The top-level `AS` separating the expression and type inside
// `CAST(expression AS type)`, or -1 when the call is not a valid CAST.
function findCastAsIndex(sql, start, end) {
  let depth = 0;
  let i = start;
  while (i < end) {
    const skip = skipQuotedOrComment(sql, i);
    if (skip !== -1) {
      i = Math.min(skip, end);
      continue;
    }
    const char = sql[i];
    if (char === '(') {
      depth++;
      i++;
      continue;
    }
    if (char === ')') {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (
      depth === 0 &&
      /[A-Za-z_]/.test(char) &&
      !IDENTIFIER_CHAR.test(sql[i - 1] ?? '')
    ) {
      const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i, end));
      if (word) {
        if (
          word[0].toUpperCase() === 'AS' &&
          !IDENTIFIER_CHAR.test(sql[i + word[0].length] ?? '')
        ) {
          return i;
        }
        i += word[0].length;
        continue;
      }
    }
    i++;
  }
  return -1;
}

// Skip the collation name after a `COLLATE` keyword (from `index`, just after
// the keyword), returning the offset after it or -1 when none follows. A
// collation is expression syntax, not a run-time value: its name (optionally
// schema-qualified, quoted, or Unicode-escaped quoted as `U&"..."`) must not be
// flattened into an identifier placeholder between adjacent literals
// (`'ALTER TABLE x RENA' COLLATE "C" || 'ME TO y'`). Whitespace and comments
// around the dots are ignored, matching PostgreSQL's name parser.
function skipCollationName(sql, index, limit = sql.length) {
  const skipTrivia = (from) => {
    const at = skipWhitespaceAndComments(sql, from);
    return at >= limit ? limit : at;
  };
  const readQuotedIdentifier = (quoteAt) => {
    let i = quoteAt + 1;
    while (i < limit) {
      if (sql[i] === '"') {
        if (i + 1 < limit && sql[i + 1] === '"') i += 2;
        else return i + 1;
      } else {
        i++;
      }
    }
    return i;
  };
  // A `UESCAPE '...'` clause is part of the preceding `U&"..."` identifier
  // token, not a separate expression value. PostgreSQL accepts any Sconst,
  // including dollar-quoted literals.
  const skipUescapeClause = (from) => {
    const clause = unicodeEscapeClauseAfter(sql, from, limit);
    return clause && clause.escapeChar ? clause.end : from;
  };
  const readName = (from) => {
    const at = skipTrivia(from);
    if (at >= limit) return null;
    if (sql[at] === '"') return readQuotedIdentifier(at);
    if (
      at + 2 < limit &&
      (sql[at] === 'U' || sql[at] === 'u') &&
      sql[at + 1] === '&' &&
      sql[at + 2] === '"'
    ) {
      // PostgreSQL Unicode-escaped quoted identifier `U&"..."`, optionally
      // followed by `UESCAPE '...'`; the whole thing is one identifier token.
      return skipUescapeClause(readQuotedIdentifier(at + 2));
    }
    const word = IDENTIFIER_WORD.exec(sql.slice(at, limit));
    return word ? at + word[0].length : null;
  };

  let end = readName(index);
  if (end === null) return -1;
  for (;;) {
    const dot = skipTrivia(end);
    if (dot >= limit || sql[dot] !== '.') return end;
    const next = readName(dot + 1);
    if (next === null) return end;
    end = next;
  }
}

// Read a plpgsql `EXECUTE command-string` expression starting at `start` (just
// after the keyword) and flatten it to the SQL text it builds: string literals
// and dollar-quoted arguments contribute their contents (with `format`
// placeholders standing in for identifiers), while comments, `||`
// concatenation and the rest of the expression syntax become separators. That
// lets a rename split across `EXECUTE 'ALTER TABLE x ' || 'RENAME TO y'`, or
// wrapped in `format(...)` / parentheses, still be scanned as one statement.
// A function call or subquery that supplies a run-time value (e.g.
// `quote_ident('x')`, `lower('X')`, `(SELECT 'x')`) is flattened to a single
// identifier placeholder; `concat()` joins all of its arguments as command text,
// a `format` format string stays visible so its `%I`/`%L` placeholders stand in
// for the identifiers and values it interpolates while each `%s` placeholder is
// replaced in place with its corresponding argument's command text (so clauses
// split across the format string and its arguments are still one statement), a
// `%s` format placeholder still marks the expression unresolved, and every
// argument not consumed as raw `%s` SQL (plus any other call argument or scalar
// subquery) is scanned as its own execution scope so string literals inside it
// are not silently dropped. A type cast (`expr::type`, `CAST(expr AS type)`)
// contributes the flattened expression only, not a placeholder for its type
// name. A `COLLATE` collation name is expression syntax and contributes
// nothing. A trailing `INTO`/`USING` clause or the `LOOP` that ends
// `FOR ... IN EXECUTE` is not part of the command string.
// Returns { code, map, end, unresolved, hasPlaceholder, extraBodies,
// hasSqlPlaceholder }, where map[i] is the source offset of code[i],
// `unresolved` is true when the expression depends on a variable or other
// run-time value, `hasPlaceholder` is true when a run-time value or format
// placeholder was flattened to `x`, extraBodies are nested execution scopes
// discovered in skipped call arguments or scalar subqueries, and
// hasSqlPlaceholder reports a `%s` substitution in a format string.
function readExecuteExpression(
  sql,
  start,
  limit = sql.length,
  { argument = false, formatString = false, formatArgs = null, formatState = null } = {}
) {
  let i = start;
  let depth = 0;
  let code = '';
  const map = [];
  let pending = -1;
  let pendingQuoted = false;
  let unresolved = false;
  let hasPlaceholder = false;
  let hasSqlPlaceholder = false;
  const extraBodies = [];

  const flush = (at = i) => {
    if (pending === -1) return;
    const run = sql.slice(pending, at);
    if (pendingQuoted || /[\p{L}\p{N}_\u0080-\u{10FFFF}]/u.test(run)) {
      // A function call, variable or quoted identifier supplies a run-time
      // value (e.g. `format(...)`, `quote_ident(name)`); keep it as one token so
      // the surrounding literals stay separate words. Quoted identifiers stay
      // opaque even when their text is punctuation-only (`"$"`, `" "`).
      unresolved = true;
      for (const ch of [' ', 'x', ' ']) {
        code += ch;
        map.push(pending);
      }
    }
    // Punctuation and concatenation syntax (`||`, parentheses) is not part of
    // the command string, so emit nothing and let adjacent literals join
    // exactly as PostgreSQL concatenates them.
    pending = -1;
    pendingQuoted = false;
  };
  const appendContent = (text, sourceOf) => {
    for (let k = 0; k < text.length; ) {
      const placeholder = /^%(?:(\d+)\$)?[ILs]/.exec(text.slice(k));
      if (placeholder) {
        const spec = placeholder[0];
        const type = spec[spec.length - 1];
        let argIndex = -1;
        if (formatString && formatState) {
          if (placeholder[1] !== undefined) {
            argIndex = Number(placeholder[1]) - 1;
            formatState.nextIndex = Math.max(formatState.nextIndex, argIndex + 1);
          } else {
            argIndex = formatState.nextIndex++;
          }
        }
        if (type === 's') {
          if (formatString) hasSqlPlaceholder = true;
          const argResult =
            formatString && formatArgs && argIndex >= 0 ? formatArgs[argIndex] : null;
          if (argResult) {
            // `%s` splices the argument as raw SQL: compose its command text at
            // the placeholder position so a clause split across the format
            // string and the argument is scanned as one statement.
            if (formatState) formatState.used.add(argIndex);
            appendResult(argResult);
            k += spec.length;
            continue;
          }
        }
        hasPlaceholder = true;
        code += 'x';
        map.push(sourceOf(k));
        k += spec.length;
      } else {
        code += text[k];
        map.push(sourceOf(k));
        k++;
      }
    }
  };
  const appendDecoded = (text, base, escapeKind, escapeChar = '\\') => {
    const decoded =
      escapeKind === 'e'
        ? decodeEWithMap(text)
        : escapeKind === 'unicode'
          ? decodeUnicodeEscapesWithMap(text, escapeChar)
          : decodeDoubledQuotesWithMap(text);
    appendContent(decoded.code, (k) => base + decoded.map[k]);
  };
  const emitPlaceholder = (sourceIndex) => {
    hasPlaceholder = true;
    for (const ch of [' ', 'x', ' ']) {
      code += ch;
      map.push(sourceIndex);
    }
  };
  const appendResult = (result) => {
    if (result.hasPlaceholder) hasPlaceholder = true;
    for (let k = 0; k < result.code.length; k++) {
      code += result.code[k];
      map.push(result.map[k]);
    }
  };
  const handleCall = (callStart, functionName, callOpen, callEnd) => {
    const upperName = functionName.toUpperCase();
    if (upperName === 'FORMAT') {
      // The format string is SQL text with placeholders. `%s` interpolates
      // its corresponding argument as raw SQL, so compose the argument's
      // command text at the placeholder position; `%I`/`%L` stay
      // identifier/value placeholders. Any argument not consumed as raw
      // `%s` SQL (or any unresolved argument) still scans as its own
      // execution scope so SQL literals inside it are not dropped. Flush any
      // pending operand (quoted identifier or variable) first so it stays
      // separated from the format string; concatenation syntax still emits
      // nothing.
      flush();
      const args = splitArgumentSpans(sql, callOpen + 1, callEnd - 1);
      const hasFormatArg = args.length > 0 && args[0].start < args[0].end;
      const argResults = args.slice(1).map((arg) =>
        arg.start < arg.end
          ? readExecuteExpression(sql, arg.start, arg.end, { argument: true })
          : null
      );
      if (hasFormatArg) {
        const formatState = { used: new Set(), nextIndex: 0 };
        const formatArg = readExecuteExpression(sql, args[0].start, args[0].end, {
          argument: true,
          formatString: true,
          formatArgs: argResults,
          formatState,
        });
        appendResult(formatArg);
        if (formatArg.unresolved || formatArg.hasSqlPlaceholder) unresolved = true;
        extraBodies.push(...formatArg.extraBodies);
        for (let idx = 0; idx < argResults.length; idx++) {
          const argResult = argResults[idx];
          if (!argResult) continue;
          if (argResult.unresolved || argResult.hasSqlPlaceholder) unresolved = true;
          extraBodies.push(...argResult.extraBodies);
          if (!formatState.used.has(idx) && argResult.code.trim()) {
            extraBodies.push({ synthetic: true, code: argResult.code, map: argResult.map });
          }
        }
      } else {
        emitPlaceholder(callStart);
        for (const argResult of argResults) {
          if (!argResult) continue;
          if (argResult.unresolved || argResult.hasSqlPlaceholder) unresolved = true;
          extraBodies.push(...argResult.extraBodies);
          if (argResult.code.trim()) {
            extraBodies.push({ synthetic: true, code: argResult.code, map: argResult.map });
          }
        }
      }
    } else if (upperName === 'CONCAT') {
      // concat() joins all of its arguments into the command string, so
      // flatten each argument into the same statement scope (including
      // pieces split across literals). Flush a pending run-time operand first
      // so it stays separated from the concatenated text.
      flush();
      const args = splitArgumentSpans(sql, callOpen + 1, callEnd - 1);
      for (const arg of args) {
        if (arg.start >= arg.end) continue;
        const argResult = readExecuteExpression(sql, arg.start, arg.end, { argument: true });
        appendResult(argResult);
        if (argResult.unresolved) unresolved = true;
        extraBodies.push(...argResult.extraBodies);
      }
    } else if (upperName === 'CAST') {
      // `CAST(expression AS type)` runs its expression and ignores the type
      // name; scan only the expression side of the top-level AS.
      const asIndex = findCastAsIndex(sql, callOpen + 1, callEnd - 1);
      if (asIndex !== -1) {
        flush();
        const castExpression = readExecuteExpression(sql, callOpen + 1, asIndex);
        appendResult(castExpression);
        if (castExpression.unresolved || castExpression.hasSqlPlaceholder) {
          unresolved = true;
        }
        extraBodies.push(...castExpression.extraBodies);
      } else {
        emitPlaceholder(pending === -1 ? callStart : pending);
        pending = -1;
        pendingQuoted = false;
      }
    } else {
      emitPlaceholder(pending === -1 ? callStart : pending);
      pending = -1;
      pendingQuoted = false;
      // Other function arguments supply run-time values, so they do not
      // belong in the command-string head. A string literal argument can
      // still contain the executed SQL (a custom builder), so keep each
      // argument as its own execution scope instead of dropping it.
      const args = splitArgumentSpans(sql, callOpen + 1, callEnd - 1);
      for (const arg of args) {
        if (arg.start >= arg.end) continue;
        const argResult = readExecuteExpression(sql, arg.start, arg.end, { argument: true });
        if (argResult.unresolved) unresolved = true;
        extraBodies.push(...argResult.extraBodies);
        if (argResult.code.trim()) {
          extraBodies.push({ synthetic: true, code: argResult.code, map: argResult.map });
        }
      }
    }
  };

  while (i < limit) {
    const char = sql[i];
    const next = sql[i + 1];

    if (char === '-' && next === '-') {
      flush();
      i = lineCommentEnd(sql, i, limit);
      continue;
    }
    if (char === '/' && next === '*') {
      flush();
      let nest = 1;
      i += 2;
      while (i < limit && nest > 0) {
        if (sql.startsWith('/*', i)) {
          nest++;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          nest--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    const atTokenStart = !/[\p{L}\p{N}_$]/u.test(sql[i - 1] ?? '');
    const escapePrefix = atTokenStart && /[EeNn]/.test(char) && next === "'";
    const unicodePrefix =
      atTokenStart && (char === 'U' || char === 'u') && next === '&' && sql[i + 2] === "'";
    if (escapePrefix || unicodePrefix) {
      // `E'...'`, `N'...'` and `U&'...'` prefixes are literal syntax, not
      // runtime operands. Advance to the quote so the literal is decoded below
      // (including its optional UESCAPE clause) rather than flattening the
      // prefix into a placeholder between adjacent command-string fragments.
      flush();
      i += unicodePrefix ? 2 : 1;
      continue;
    }
    if (char === "'") {
      flush();
      const previous = sql[i - 1] ?? '';
      const escapes =
        /[Ee]/.test(previous) && !/[\p{L}\p{N}_$]/u.test(sql[i - 2] ?? '');
      const unicodeEscapes =
        previous === '&' &&
        /[Uu]/.test(sql[i - 2] ?? '') &&
        !/[\p{L}\p{N}_$]/u.test(sql[i - 3] ?? '');
      let j = i + 1;
      while (j < limit) {
        if (escapes && sql[j] === '\\') j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      let escapeChar = '\\';
      let clauseEnd = Math.min(j + 1, limit);
      if (unicodeEscapes && j < limit) {
        const clause = unicodeEscapeClauseAfter(sql, j + 1);
        if (clause) {
          if (clause.escapeChar) escapeChar = clause.escapeChar;
          else unresolved = true;
          clauseEnd = Math.min(clause.end, limit);
        }
      }
      appendDecoded(
        sql.slice(i + 1, Math.min(j, limit)),
        i + 1,
        escapes ? 'e' : unicodeEscapes ? 'unicode' : 'plain',
        escapeChar
      );
      i = clauseEnd;
      continue;
    }
    const tag = dollarTagAt(sql, i);
    if (tag) {
      flush();
      const bodyStart = i + tag[0].length;
      const close = sql.indexOf(tag[0], bodyStart);
      const bodyEnd = close === -1 || close > limit ? limit : close;
      appendContent(sql.slice(bodyStart, bodyEnd), (k) => bodyStart + k);
      i = close === -1 || close > limit ? limit : close + tag[0].length;
      continue;
    }
    if (char === '"') {
      // A quoted schema or function name can qualify a call
      // (`"pg_catalog".format(...)`, `"pg_catalog"."format"(...)`). Treat
      // those quoted segments as call syntax, not as run-time operands.
      const qualified = readQualifiedFunctionName(sql, i, limit);
      if (qualified) {
        const callOpen = skipWhitespaceAndComments(sql, qualified.end);
        if (callOpen < limit && sql[callOpen] === '(') {
          const callEnd = Math.min(matchingParenEnd(sql, callOpen), limit);
          handleCall(i, qualified.name, callOpen, callEnd);
          i = callEnd;
          continue;
        }
      }
      // A quoted identifier is expression syntax, not command-string text.
      if (pending === -1) pending = i;
      pendingQuoted = true;
      i++;
      while (i < limit) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') i += 2;
          else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      continue;
    }
    if (char === ':' && next === ':') {
      // A type cast's type name is expression syntax, not a runtime value.
      flush();
      i = skipCastType(sql, i + 2, limit);
      continue;
    }
    if (depth === 0 && char === ';') break;
    if (depth === 0 && /[\p{L}_]/u.test(char) && !/[\p{L}\p{N}_$]/u.test(sql[i - 1] ?? '')) {
      const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(sql.slice(i, i + 64));
      if (word && ['INTO', 'USING', 'LOOP'].includes(word[0].toUpperCase())) break;
    }
    if (
      /[\p{L}_]/u.test(char) &&
      !/[\p{L}\p{N}_$]/u.test(sql[i - 1] ?? '')
    ) {
      const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(sql.slice(i, i + 128));
      if (word) {
        if (
          word[0].toUpperCase() === 'COLLATE' &&
          !IDENTIFIER_CHAR.test(sql[i - 1] ?? '') &&
          !IDENTIFIER_CHAR.test(sql[i + word[0].length] ?? '')
        ) {
          const collationEnd = skipCollationName(sql, i + word[0].length, limit);
          if (collationEnd !== -1) {
            flush();
            i = collationEnd;
            continue;
          }
        }
        // A function call supplies a run-time value. Keep the whole call as one
        // identifier placeholder so its arguments do not split the relation head
        // (`quote_ident('x')`, `lower('X')`, `pg_catalog.format(...)`). Read a
        // schema-qualified name (including quoted segments such as
        // `pg_catalog."format"`) as one call so its qualifier is not mistaken for
        // a separate run-time operand.
        const qualified = readQualifiedFunctionName(sql, i, limit);
        if (qualified) {
          const callOpen = skipWhitespaceAndComments(sql, qualified.end);
          if (callOpen < limit && sql[callOpen] === '(') {
            const callEnd = Math.min(matchingParenEnd(sql, callOpen), limit);
            handleCall(i, qualified.name, callOpen, callEnd);
            i = callEnd;
            continue;
          }
        }
      }
    }
    if (char === '(') {
      // A scalar subquery supplies a run-time value; flatten it to a single
      // placeholder rather than scanning its SELECT list as command-string text.
      const inner = skipWhitespaceAndComments(sql, i + 1);
      const innerWord = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(sql.slice(inner, inner + 64));
      if (
        innerWord &&
        ['SELECT', 'WITH', 'VALUES', 'TABLE'].includes(innerWord[0].toUpperCase())
      ) {
        flush();
        const end = Math.min(matchingParenEnd(sql, i), limit);
        emitPlaceholder(i);
        // A scalar subquery supplies a run-time value, so keep its SELECT list
        // out of the command-string head. Its string literals are still an
        // execution scope of their own and an unresolved subquery must not
        // turn the literals into data.
        const subquery = readExecuteExpression(sql, i + 1, Math.max(i + 1, end - 1), {
          argument: true,
        });
        if (subquery.unresolved) unresolved = true;
        extraBodies.push(...subquery.extraBodies);
        if (subquery.code.trim()) {
          extraBodies.push({ synthetic: true, code: subquery.code, map: subquery.map });
        }
        i = end;
        continue;
      }
    }
    if (char === '(') depth++;
    else if (char === ')' && depth > 0) depth--;
    if (/\s/.test(char)) {
      // Whitespace in the EXECUTE expression is not part of the command string;
      // only whitespace inside its literals contributes to the built SQL.
      flush();
      i++;
      continue;
    }
    if (pending === -1) pending = i;
    i++;
  }

  flush();
  return { code, map, end: i, unresolved, hasPlaceholder, extraBodies, hasSqlPlaceholder };
}

// The previous significant token before `index` in `chars`, skipping whitespace
// (masked comments and literals are whitespace). Quoted identifiers are
// returned whole; words are upper-cased; other punctuation is one character.
function previousToken(chars, index) {
  let end = index;
  while (end > 0 && /\s/.test(chars[end - 1])) end--;
  if (end === 0) return null;
  if (chars[end - 1] === '"') {
    let start = end - 1;
    while (start > 0) {
      start--;
      if (chars[start] === '"') {
        if (start > 0 && chars[start - 1] === '"') start--;
        else break;
      }
    }
    return { kind: 'quoted', token: '"', start, end };
  }
  let start = end;
  while (start > 0 && IDENTIFIER_CHAR.test(chars[start - 1])) start--;
  if (start < end) {
    return {
      kind: 'word',
      token: chars.slice(start, end).join('').toUpperCase(),
      start,
      end,
    };
  }
  return { kind: 'punct', token: chars[end - 1], start: end - 1, end };
}

// True when the token before `index` can start a plpgsql statement: the start
// of a body, a semicolon, or the keyword that introduces a nested statement.
function isStatementBoundaryBefore(chars, index) {
  const token = previousToken(chars, index);
  if (!token) return true;
  if (token.kind === 'punct' && token.token === ';') return true;
  if (
    token.kind === 'word' &&
    (token.token === 'BEGIN' ||
      token.token === 'THEN' ||
      token.token === 'ELSE' ||
      token.token === 'LOOP')
  ) {
    return true;
  }
  // Labels can be stacked (`<<outer>><<inner>> EXECUTE ...`).
  return token.kind === 'punct' && token.token === '>' && hasLabelBefore(chars, index);
}

// True when `index` follows a plpgsql statement label (`<<label>>`), with
// optional whitespace between the label and the statement.
function hasLabelBefore(chars, index) {
  let end = index;
  while (end > 0 && /\s/.test(chars[end - 1])) end--;
  if (end < 4 || chars[end - 1] !== '>' || chars[end - 2] !== '>') return false;
  const label = previousToken(chars, end - 2);
  if (!label || (label.kind !== 'word' && label.kind !== 'quoted')) return false;
  let before = label.start;
  while (before > 0 && /\s/.test(chars[before - 1])) before--;
  if (before < 2 || chars[before - 1] !== '<' || chars[before - 2] !== '<') return false;
  return isStatementBoundaryBefore(chars, before - 2);
}

function isIdentifierLike(token) {
  return token != null && (token.kind === 'word' || token.kind === 'quoted');
}

// True when the `IN` token at `inToken` is the target-list separator of a
// plpgsql `FOR target [, ...] IN ...` loop (`FOR r IN EXECUTE ...`). A SQL
// predicate such as `WHERE a IN execute` has an expression before `IN` (for
// example a WHERE keyword before the column) rather than a bare target list,
// so its `execute` is a column identifier and not the dynamic EXECUTE keyword.
function isForLoopTargetIn(chars, inToken) {
  let cursor = inToken.start;
  let token = previousToken(chars, cursor);
  if (!isIdentifierLike(token)) return false;
  cursor = token.start;
  for (;;) {
    token = previousToken(chars, cursor);
    if (!token) return false;
    if (token.kind === 'word' && token.token === 'FOR') return true;
    if (!(token.kind === 'punct' && token.token === ',')) return false;
    const target = previousToken(chars, token.start);
    if (!isIdentifierLike(target)) return false;
    cursor = target.start;
  }
}

// True when the `FOR` token at `forToken` belongs to `OPEN cursor FOR ...`
// (`OPEN c FOR EXECUTE ...`), optionally with cursor arguments or a scroll
// specification between the cursor name and FOR / OPEN.
function isOpenCursorFor(chars, forToken) {
  let cursor = forToken.start;
  let token = previousToken(chars, cursor);
  if (!token) return false;
  if (token.kind === 'word' && token.token === 'SCROLL') {
    // SCROLL and NO are also valid cursor names (`OPEN scroll FOR ...`,
    // `OPEN no SCROLL FOR ...`). Only consume them as scroll modifiers when a
    // cursor name remains between them and OPEN.
    const beforeScroll = previousToken(chars, token.start);
    if (beforeScroll && !(beforeScroll.kind === 'word' && beforeScroll.token === 'OPEN')) {
      cursor = token.start;
      token = beforeScroll;
      if (token && token.kind === 'word' && token.token === 'NO') {
        const beforeNo = previousToken(chars, token.start);
        if (beforeNo && !(beforeNo.kind === 'word' && beforeNo.token === 'OPEN')) {
          cursor = token.start;
          token = beforeNo;
        }
      }
    }
  }
  if (token && token.kind === 'punct' && token.token === ')') {
    let depth = 0;
    while (token) {
      if (token.kind === 'punct' && token.token === ')') depth++;
      else if (token.kind === 'punct' && token.token === '(') depth--;
      cursor = token.start;
      if (depth === 0) break;
      token = previousToken(chars, cursor);
    }
    if (depth !== 0) return false;
    token = previousToken(chars, cursor);
  }
  if (!isIdentifierLike(token)) return false;
  cursor = token.start;
  token = previousToken(chars, cursor);
  return token != null && token.kind === 'word' && token.token === 'OPEN';
}

// True when the EXECUTE at `index` is the plpgsql statement keyword rather than
// an identifier (table, column, variable, label, etc.). A statement keyword
// starts a code body or follows a semicolon, a block/control keyword, a label,
// or one of the valid dynamic-command heads (`RETURN QUERY EXECUTE`,
// `FOR ... IN EXECUTE`, `OPEN ... FOR EXECUTE`). In a SQL query inside a code
// body, a column named execute after `IN` (for example in an OPEN cursor query
// or FOR loop query) is a predicate operand, not a dynamic command.
function isExecuteStatementStart(chars, index) {
  const previous = previousToken(chars, index);
  if (!previous) return true;
  if (previous.kind === 'punct' && previous.token === ';') return true;
  if (previous.kind === 'punct' && previous.token === '>') {
    return hasLabelBefore(chars, index);
  }
  if (previous.kind !== 'word') return false;
  if (
    previous.token === 'BEGIN' ||
    previous.token === 'THEN' ||
    previous.token === 'ELSE' ||
    previous.token === 'LOOP'
  ) {
    return true;
  }
  if (previous.token === 'QUERY') {
    const beforeQuery = previousToken(chars, previous.start);
    return beforeQuery != null && beforeQuery.kind === 'word' && beforeQuery.token === 'RETURN';
  }
  if (previous.token === 'IN') {
    return isForLoopTargetIn(chars, previous);
  }
  if (previous.token === 'FOR') {
    return isOpenCursorFor(chars, previous);
  }
  return false;
}

// True when the unquoted word `execute` at `index` is an identifier in a SQL
// CASE result position rather than a plpgsql dynamic EXECUTE statement. The
// result position does not have to start with `execute`: qualified (`t.execute`),
// expression-wrapped (`coalesce(execute, ...)`) and repeated (`execute + execute`)
// identifiers are still inside the branch begun by THEN/ELSE. Scan backwards
// through the already masked code body to the nearest enclosing branch keyword,
// stopping at statement and control boundaries so an earlier statement's THEN
// cannot qualify it. A SQL CASE expression closes with plain END and cannot
// contain a top-level semicolon, while a plpgsql CASE statement closes with
// END CASE and its statement branches are semicolon-separated.
function isSqlCaseResultIdentifier(chars, sql, index, wordLength) {
  let branchFound = false;
  let previous = index - 1;
  while (previous >= 0) {
    const char = chars[previous];
    if (/\s/.test(char)) {
      previous--;
      continue;
    }
    if (char === '"') {
      let start = previous - 1;
      while (start >= 0) {
        if (chars[start] === '"') {
          if (start > 0 && chars[start - 1] === '"') start -= 2;
          else break;
        } else {
          start--;
        }
      }
      if (start < 0) return false;
      previous = start - 1;
      continue;
    }
    if (IDENTIFIER_CHAR.test(char)) {
      let start = previous;
      while (start >= 0 && IDENTIFIER_CHAR.test(chars[start])) start--;
      const token = chars
        .slice(start + 1, previous + 1)
        .join('')
        .toUpperCase();
      if (token === 'THEN' || token === 'ELSE') {
        branchFound = true;
        break;
      }
      if (
        ['WHEN', 'CASE', 'END', 'BEGIN', 'LOOP', 'IF'].includes(token)
      ) {
        return false;
      }
      previous = start;
      continue;
    }
    if (char === ';') return false;
    previous--;
  }
  if (!branchFound) return false;

  let depth = 1;
  let i = index + wordLength;
  while (i < sql.length) {
    const skip = skipQuotedOrComment(sql, i);
    if (skip !== -1) {
      i = skip;
      continue;
    }
    const char = sql[i];
    if (char === ';') return false;
    if (/[\p{L}_]/u.test(char) && !IDENTIFIER_CHAR.test(sql[i - 1] ?? '')) {
      const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(sql.slice(i, i + 64));
      if (word) {
        const upper = word[0].toUpperCase();
        if (upper === 'CASE') {
          depth++;
        } else if (upper === 'END') {
          const afterEnd = skipWhitespaceAndComments(sql, i + word[0].length);
          const nextWord = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(sql.slice(afterEnd, afterEnd + 64));
          const afterUpper = nextWord ? nextWord[0].toUpperCase() : '';
          if (afterUpper === 'CASE') {
            depth--;
            if (depth === 0) return false;
            i = afterEnd + nextWord[0].length;
            continue;
          }
          if (['IF', 'LOOP', 'WHILE', 'REPEAT', 'FOR'].includes(afterUpper)) {
            i = afterEnd + (nextWord ? nextWord[0].length : 0);
            continue;
          }
          depth--;
          if (depth === 0) return true;
        }
        i += word[0].length;
        continue;
      }
    }
    i++;
  }
  return false;
}

// Mask comments and quoted literals for executable-code scanning (renames and
// required-column clauses). Unlike maskCommentsAndQuotes, quoted identifiers
// stay visible because their punctuation (a hyphen, say) must not split a
// statement or action, and only executable bodies are collected. Comments and
// non-executed strings inside a DO block are data; the body itself and its
// EXECUTE command strings are code.
function maskForRenameScan(sql, inCodeBody = false) {
  const chars = sql.split('');
  const bodies = [];
  const dataBodies = [];
  let hasUnresolvedExecute = false;
  let i = 0;

  while (i < sql.length) {
    const char = sql[i];
    const next = sql[i + 1];

    // A plpgsql EXECUTE runs its command string at migration time. Handle the
    // whole expression here so `format(...)`, concat() and `||` concatenation
    // are flattened before the literals are masked. EXECUTE is dynamic SQL
    // only in statement position or after `FOR ... IN`, `OPEN ... FOR` or
    // `RETURN QUERY` (see isExecuteStatementStart); as an unquoted identifier
    // in ADD/ALTER/TABLE/RENAME position it is ordinary SQL, and a
    // run-time/unknown EXECUTE expression needs the data-literal fallback below.
    const unicodeEnd = unicodeEscapedIdentifierEnd(sql, i);
    if (unicodeEnd !== -1) {
      // Keep the whole `U&"..."` (and any `UESCAPE '...'` clause) visible for
      // tokenization, including its optional escape string literal. Handle it
      // before the code-body word scanner, which would otherwise consume the
      // leading `U` and let the quote branch mask the UESCAPE literal.
      i = unicodeEnd;
      continue;
    }

    if (inCodeBody && /[\p{L}_]/u.test(char) && !IDENTIFIER_CHAR.test(sql[i - 1] ?? '')) {
      const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(sql.slice(i, i + 64));
      if (word) {
        const keyword = word[0].toUpperCase();
        if (
          keyword === 'EXECUTE' &&
          isExecuteStatementStart(chars, i) &&
          !isSqlCaseResultIdentifier(chars, sql, i, word[0].length)
        ) {
          const expression = readExecuteExpression(sql, i + word[0].length);
          if (expression.code.trim() || expression.unresolved || expression.hasPlaceholder) {
            bodies.push({
              synthetic: true,
              commandExpression: true,
              conditional: expressionHasConditionalFlow(
                sql.slice(i + word[0].length, expression.end)
              ),
              code: expression.code,
              map: expression.map,
              end: expression.end,
              start: i,
              unresolved: expression.unresolved,
              hasPlaceholder: expression.hasPlaceholder,
            });
          }
          bodies.push(...expression.extraBodies);
          if (expression.unresolved) hasUnresolvedExecute = true;
          for (let j = i + word[0].length; j < expression.end; j++) {
            if (sql[j] !== '\n') chars[j] = ' ';
          }
          i = expression.end;
          continue;
        }
        i += word[0].length;
        continue;
      }
    }

    if (char === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') {
        chars[i] = ' ';
        i++;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      let depth = 1;
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i)) {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          depth++;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          depth--;
          i += 2;
        } else {
          if (sql[i] !== '\n') chars[i] = ' ';
          i++;
        }
      }
      continue;
    }
    if (char === '"') {
      // Keep the quoted identifier (including punctuation) for tokenization.
      i++;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') i += 2;
          else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      continue;
    }
    const tag = dollarTagAt(sql, i);
    if (tag) {
      const bodyStart = i + tag[0].length;
      const close = sql.indexOf(tag[0], bodyStart);
      const bodyEnd = close === -1 ? sql.length : close;
      const endExclusive = close === -1 ? sql.length : close + tag[0].length;
      if (opensCodeBody(chars, i)) {
        bodies.push({ start: bodyStart, end: bodyEnd, stringLiteral: false });
      } else if (inCodeBody) {
        dataBodies.push({ start: bodyStart, end: bodyEnd, stringLiteral: false });
      }
      for (let j = i; j < endExclusive; j++) {
        if (sql[j] !== '\n') chars[j] = ' ';
      }
      i = endExclusive;
      continue;
    }
    if (char === "'") {
      let escapes = false;
      let unicodeEscapes = false;
      let prefixStart = i;
      if (/[Ee]/.test(sql[i - 1] ?? '') && !/[\p{L}\p{N}_$]/u.test(sql[i - 2] ?? '')) {
        escapes = true;
        prefixStart = i - 1;
      } else if (
        (sql[i - 1] === 'N' || sql[i - 1] === 'n') &&
        !/[\p{L}\p{N}_$]/u.test(sql[i - 2] ?? '')
      ) {
        prefixStart = i - 1;
      } else if (
        sql[i - 1] === '&' &&
        /[Uu]/.test(sql[i - 2] ?? '') &&
        !/[\p{L}\p{N}_$]/u.test(sql[i - 3] ?? '')
      ) {
        unicodeEscapes = true;
        prefixStart = i - 2;
      }

      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') {
          j += 2;
        } else if (sql[j] === "'" && sql[j + 1] === "'") {
          j += 2;
        } else if (sql[j] === "'") {
          break;
        } else {
          j++;
        }
      }
      const bodyEnd = Math.min(j, sql.length);
      let escapeCharacter = '\\';
      let clauseEnd = bodyEnd + 1;
      let unresolvedEscapeClause = false;
      if (unicodeEscapes && j < sql.length) {
        const clause = unicodeEscapeClauseAfter(sql, j + 1);
        if (clause) {
          if (clause.escapeChar) escapeCharacter = clause.escapeChar;
          else unresolvedEscapeClause = true;
          clauseEnd = clause.end;
        }
      }
      const body = {
        start: i + 1,
        end: bodyEnd,
        stringLiteral: true,
        escapes,
        unicodeEscapes,
        escapeCharacter,
        unresolvedEscapeClause,
      };
      if (opensCodeBody(chars, prefixStart)) {
        bodies.push(body);
      } else if (inCodeBody) {
        dataBodies.push(body);
      }
      for (let k = prefixStart; k < clauseEnd && k < sql.length; k++) {
        if (sql[k] !== '\n') chars[k] = ' ';
      }
      i = clauseEnd;
      continue;
    }
    i++;
  }

  if (hasUnresolvedExecute) bodies.push(...dataBodies);
  return { masked: chars.join(''), bodies };
}

// Mask quoted identifiers in an already masked copy so a quoted identifier that
// happens to contain `ALTER TABLE` cannot start a statement, while offsets stay
// aligned with the original text.
function maskQuotedIdentifiers(text) {
  const chars = text.split('');
  let i = 0;
  while (i < text.length) {
    const unicodeEnd = unicodeEscapedIdentifierEnd(text, i);
    if (unicodeEnd !== -1) {
      for (let end = i; end < unicodeEnd; end++) {
        if (text[end] !== '\n') chars[end] = ' ';
      }
      i = unicodeEnd;
      continue;
    }
    if (text[i] !== '"') {
      i++;
      continue;
    }
    chars[i] = ' ';
    i++;
    while (i < text.length) {
      if (text[i] === '"') {
        chars[i] = ' ';
        if (text[i + 1] === '"') {
          chars[i + 1] = ' ';
          i += 2;
        } else {
          i++;
          break;
        }
      } else {
        if (text[i] !== '\n') chars[i] = ' ';
        i++;
      }
    }
  }
  return chars.join('');
}

// The position of the first action token after the
// `ALTER TABLE [IF EXISTS] [ONLY] [schema.]name [*]` head at `index`, or null.
// Parsing the relation name rather than regex-matching a word prevents a table
// named `rename` from being read as a rename action
// (`ALTER TABLE rename OWNER TO app`).
function alterTableActionStart(sql, index) {
  const head = /^ALTER\s+(?:FOREIGN\s+)?TABLE\b/i.exec(sql.slice(index));
  if (!head) return null;
  let token = tokenAt(sql, index + head[0].length);
  if (token.token === 'IF') {
    token = tokenAt(sql, token.end);
    if (token.token === 'NOT') token = tokenAt(sql, token.end);
    if (token.token !== 'EXISTS') return null;
    token = tokenAt(sql, token.end);
  }
  if (token.token === 'ONLY') token = tokenAt(sql, token.end);
  if (!isIdentifierToken(token.token)) return null;

  let next = tokenAt(sql, token.end);
  if (next.token === '*') next = tokenAt(sql, next.end);
  while (next.token === '.') {
    const name = tokenAt(sql, next.end);
    if (!isIdentifierToken(name.token)) return null;
    next = tokenAt(sql, name.end);
  }
  // A flattened EXECUTE expression replaces a run-time operand with an `x`
  // placeholder. When that operand sits between the relation name and the
  // action (`'ALTER TABLE x' || t || ' RENAME TO y'`), the placeholder is an
  // extra token here; skip it so a following RENAME is still recognized.
  while (next.token === 'X') next = tokenAt(sql, next.end);
  return next.start;
}

// The kind of rename when the action at `index` starts with RENAME, or null.
// PostgreSQL renames columns (`RENAME [COLUMN] a TO b`), constraints
// (`RENAME CONSTRAINT c TO d`) and tables (`RENAME TO z`) in place; a hand-written
// migration using any of them loses the old object to `migrate deploy`. Renames
// of other objects (`ALTER INDEX ... RENAME TO`, `ALTER TYPE ... RENAME VALUE`)
// never reach here because they are not ALTER TABLE actions.
function renameKindAt(sql, index) {
  const rename = tokenAt(sql, index);
  if (rename.token !== 'RENAME') return null;
  let token = tokenAt(sql, rename.end);
  if (token.token === 'COLUMN') return 'RENAME COLUMN';
  if (token.token === 'CONSTRAINT') return 'RENAME CONSTRAINT';
  if (token.token === 'TO') return 'RENAME TABLE';
  if (token.token === 'ATTRIBUTE') return null;
  // `COLUMN` is optional: `ALTER TABLE "X" RENAME "a" TO "b"`, and the column may
  // be unquoted and named like a keyword (`RENAME type TO kind`). Require a name
  // followed by `TO`, so another action is not read as a column rename.
  if (!isIdentifierToken(token.token)) return null;
  const after = tokenAt(sql, token.end);
  return after.token === 'TO' ? 'RENAME COLUMN' : null;
}

// Rename findings relative to `code`. `lineOf` maps an offset in `code` to the
// line in the original migration, so a finding inside a DO block or a decoded
// E-string body still reports the line where the statement actually appears.
// `inCodeBody` enables plpgsql EXECUTE command-string handling.
function collectRenameFindings(code, lineOf, inCodeBody = false) {
  const { masked, bodies } = maskForRenameScan(code, inCodeBody);
  const scan = maskQuotedIdentifiers(masked);
  const findings = [];

  const pattern = /\bALTER\s+(?:FOREIGN\s+)?TABLE\b/gi;
  let match;
  while ((match = pattern.exec(scan))) {
    const actionStart = alterTableActionStart(masked, match.index);
    if (actionStart == null) continue;
    // Actions are comma-separated up to this statement's semicolon.
    const statementEnd = match.index + splitTopLevelSpans(masked.slice(match.index), ';')[0].end;
    if (actionStart >= statementEnd) continue;
    const actions = masked.slice(actionStart, statementEnd);
    for (const clause of splitTopLevelSpans(actions, ',')) {
      const actionIndex = actionStart + clause.start;
      const kind = renameKindAt(masked, actionIndex);
      if (!kind) continue;
      findings.push({ line: lineOf(actionIndex), kind });
    }
  }

  // Executable bodies are separate SQL scopes: scan each on its own so comments
  // and non-executed strings inside it stay data, while comments or quoted
  // punctuation in the surrounding statement do not hide a real rename.
  for (const body of bodies) {
    if (body.synthetic) {
      // Already flattened to the command-string SQL; map each character back to
      // the literal it came from so the reported line stays correct.
      if (body.map.length === 0) continue;
      const last = body.map.length - 1;
      findings.push(
        ...collectRenameFindings(
          body.code,
          (index) => lineOf(body.map[Math.min(index, last)]),
          true
        )
      );
      continue;
    }

    const text = code.slice(body.start, body.end);
    let bodyCode = text;
    let offsetMap = null;
    if (body.stringLiteral) {
      // `E'...'` and `U&'...'` escapes and doubled quotes change the text
      // length; keep the map from each decoded character back to its source
      // offset so the reported line still matches the original statement.
      const decoded = decodeStringBodyWithMap(text, body);
      bodyCode = decoded.code;
      offsetMap = decoded.map;
    }
    if (bodyCode.length === 0) continue;
    const bodyLineOf = offsetMap
      ? (index) => lineOf(body.start + offsetMap[Math.min(index, offsetMap.length - 1)])
      : (index) => lineOf(body.start + index);
    findings.push(...collectRenameFindings(bodyCode, bodyLineOf, true));
  }

  return findings;
}

function findRenameFindings(sql) {
  const lines = sql.split(/\r?\n/);
  const seen = new Set();
  const findings = [];
  for (const found of collectRenameFindings(sql, (index) => lineNumberAt(sql, index))) {
    const key = `${found.line}:${found.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ line: found.line, kind: found.kind, text: lines[found.line - 1]?.trim() ?? '' });
  }
  return findings;
}

// DROP findings relative to `code`. `lineOf` maps an offset in `code` to the
// line in the original migration. Scanning uses the same code-aware mask as
// renames so comments, non-executed literals, and non-code dollar-quoted data
// stay data, while executable bodies and flattened EXECUTE command strings are
// scanned for DROP keywords.
function collectDropFindings(
  code,
  lineOf,
  inCodeBody = false,
  exemptTemporaryDrops = new Set()
) {
  const { masked, bodies } = maskForRenameScan(code, inCodeBody);
  const scan = maskQuotedIdentifiers(masked);
  // Uppercase only ASCII letters: `toUpperCase` can expand non-ASCII letters
  // (`ß` -> `SS`), which would shift offsets away from the original SQL that
  // `isColumnTarget` reads. Keywords are ASCII.
  const upper = blankDollarQuoteDelimiters(scan).replace(/[a-z]/g, (char) =>
    char.toUpperCase()
  );
  const findings = [];
  const dropPatterns = [
    [
      /\bDROP\s+TABLE\b/g,
      'DROP TABLE',
      (index) => !exemptTemporaryDrops.has(index),
    ],
    [/\bDROP\s+COLUMN\b/g, 'DROP COLUMN'],
    // `COLUMN` is optional: `ALTER TABLE "X" DROP [IF EXISTS] "y"`. A DROP
    // that is an ALTER COLUMN subaction (`DROP NOT NULL`, `DROP DEFAULT`, …)
    // is not a table-level action.
    [
      /\bDROP\b/g,
      'DROP COLUMN',
      (index) =>
        startsAlterTableAction(upper, index) &&
        !isAlterColumnSubaction(upper, index) &&
        isColumnTarget(code, index + 4, 'DROP'),
    ],
    [/\bDROP\s+CONSTRAINT\b/g, 'DROP CONSTRAINT'],
    [
      /\bDROP\s+TYPE\b/g,
      'DROP TYPE',
      (index) =>
        !startsAlterTableAction(upper, index) &&
        !isAlterColumnSubaction(upper, index),
    ],
  ];
  for (const [pattern, kind, accept] of dropPatterns) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(upper))) {
      // `\b` only knows ASCII word characters, so inside `©drop` or `x$drop` it
      // reports a DROP boundary. Require the keyword to stand alone, otherwise
      // a symbol-led name would look like an action (`ADD ©drop int`).
      if (!isStandaloneKeyword(upper, match.index, match[0].length)) continue;
      if (accept && !accept(match.index)) continue;
      findings.push({ line: lineOf(match.index), kind });
    }
  }

  // Executable bodies are separate SQL scopes: scan each on its own, with
  // flattened EXECUTE expressions mapped back to the literal they came from.
  for (const body of bodies) {
    if (body.synthetic) {
      if (body.map.length === 0) continue;
      const last = body.map.length - 1;
      findings.push(
        ...collectDropFindings(
          body.code,
          (index) => lineOf(body.map[Math.min(index, last)]),
          true
        )
      );
      continue;
    }

    const text = code.slice(body.start, body.end);
    let bodyCode = text;
    let offsetMap = null;
    if (body.stringLiteral) {
      const decoded = decodeStringBodyWithMap(text, body);
      bodyCode = decoded.code;
      offsetMap = decoded.map;
    }
    if (bodyCode.length === 0) continue;
    const bodyLineOf = offsetMap
      ? (index) => lineOf(body.start + offsetMap[Math.min(index, offsetMap.length - 1)])
      : (index) => lineOf(body.start + index);
    findings.push(...collectDropFindings(bodyCode, bodyLineOf, true));
  }

  return findings;
}

function findDropFindings(sql) {
  const lines = sql.split(/\r?\n/);
  const seen = new Set();
  const findings = [];
  // These offsets belong to the top-level source. Recursive code-body scans use
  // an empty set so a nested drop cannot inherit a top-level exemption.
  const exemptTemporaryDrops = findTemporaryTableDropExemptions(sql);
  for (const found of collectDropFindings(
    sql,
    (index) => lineNumberAt(sql, index),
    false,
    exemptTemporaryDrops
  )) {
    const key = `${found.line}:${found.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ line: found.line, kind: found.kind, text: lines[found.line - 1]?.trim() ?? '' });
  }
  return findings;
}

// The word that ends just before `index` in masked text, skipping whitespace
// (masked comments and quoted identifiers are whitespace by then). Unlike
// `wordBefore`, this works on the masked string instead of a char array.
function wordBeforeText(text, index) {
  let end = index;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  // PostgreSQL identifiers may contain any non-ASCII code point (symbols,
  // emoji, combining marks and non-ASCII digits as well as letters), so use the
  // same continuation class as `IDENTIFIER_WORD` rather than ASCII or letters
  // only.
  const word = /[A-Za-z0-9_$\u0080-\u{10FFFF}]+$/u.exec(text.slice(0, end));
  const start = word ? end - word[0].length : end;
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

// Parse the `ALTER [FOREIGN] TABLE [IF EXISTS] [ONLY] [schema.]name [*]` head
// at `index` in masked SQL (quoted identifiers still visible). Returns the
// normalized table key and the offset of the first action token, or null.
function alterTableHeadAt(sql, index) {
  const head = /^ALTER\s+(?:FOREIGN\s+)?TABLE\b/i.exec(sql.slice(index));
  if (!head) return null;
  let cursor = skipIfExistsClause(sql, index + head[0].length);
  let token = tokenAt(sql, cursor);
  if (token.token === 'ONLY') cursor = token.end;
  const name = relationNameAt(sql, cursor);
  if (!name) return null;
  let end = name.end;
  token = tokenAt(sql, end);
  if (token.token === '*') end = token.end;
  return { key: JSON.stringify(name.parts), actionStart: end };
}

// True when `keyword` appears as a whole token in the statement span
// [start, end) of `sql`. Tokenizing (rather than an ASCII `\b` regex) keeps
// identifiers containing keyword text — quoted names or unquoted names with
// `$` or non-ASCII characters — from being read as the keyword itself.
function spanHasKeywordToken(sql, start, end, keyword) {
  let cursor = start;
  while (cursor < end) {
    const token = tokenAt(sql, cursor);
    if (token.start >= end) break;
    if (token.token === keyword) return true;
    cursor = token.end > cursor ? token.end : cursor + 1;
  }
  return false;
}

// Parse the table a `CREATE UNIQUE INDEX` at `keywordIndex` builds on
// (keywordIndex points just after `CREATE UNIQUE INDEX`). Returns null when
// the statement cannot be parsed; callers treat that as an existing table so
// an unusual form still gets reviewed.
function createUniqueIndexTableAt(sql, keywordIndex) {
  let cursor = keywordIndex;
  let token = tokenAt(sql, cursor);
  if (token.token === 'CONCURRENTLY') cursor = token.end;
  cursor = skipIfExistsClause(sql, cursor);
  token = tokenAt(sql, cursor);
  if (token.token !== 'ON') {
    const indexName = relationNameAt(sql, cursor);
    if (!indexName) return null;
    cursor = indexName.end;
    token = tokenAt(sql, cursor);
    if (token.token !== 'ON') return null;
  }
  cursor = token.end;
  token = tokenAt(sql, cursor);
  if (token.token === 'ONLY') cursor = token.end;
  const table = relationNameAt(sql, cursor);
  if (!table) return null;
  return { key: JSON.stringify(table.parts) };
}

function normalizedSpanText(text, start, end) {
  return text
    .slice(start, end)
    .trim()
    .replace(/\s+/g, ' ');
}

// Key of a table registered as created by an unconditional CREATE TABLE that
// cannot already exist or contain copied rows. IF NOT EXISTS may target an
// existing table, and AS SELECT/CTAS populates rows from an existing query, so
// both are treated as existing tables for data pre-check exemptions.
function unconditionalEmptyCreatedTableKey(sql, keywordEnd, statementEnd) {
  const afterIfExists = skipIfExistsClause(sql, keywordEnd);
  if (afterIfExists !== keywordEnd) return null;
  const name = relationNameAt(sql, afterIfExists);
  if (!name) return null;

  // Look for a top-level AS (AS SELECT / CTAS) after the optional column list.
  let depth = 0;
  let cursor = name.end;
  while (cursor < statementEnd) {
    const token = tokenAt(sql, cursor);
    if (token.start >= statementEnd) break;
    if (token.token === '(') depth += 1;
    else if (token.token === ')') {
      if (depth > 0) depth -= 1;
    } else if (token.token === 'AS' && depth === 0) {
      return null;
    }
    cursor = token.end > cursor ? token.end : cursor + 1;
  }
  return JSON.stringify(name.parts);
}

// True when an executable code body contains conditional, loop, exception or
// dynamic control flow. A CREATE TABLE inside such a body may not run on every
// path (and may therefore hit an existing table), so its table is not safe to
// register as row-free for data pre-check exemptions. Mirrors the conservative
// flow-control check used for temporary-table drop exemptions.
function codeBodyHasConditionalFlow(code) {
  const nested = maskForRenameScan(code, true);
  const nestedScan = maskSqlStandardFunctionBodies(nested.masked);
  // Dynamic EXECUTE itself is unconditional when it is not nested in another
  // control-flow construct; its command string is scanned as its own body.
  const flowControl =
    /\b(?:IF|ELSIF|ELSE|CASE|WHEN|LOOP|FOR|FOREACH|WHILE|EXCEPTION|RETURN|RAISE|PERFORM)\b/i;
  return flowControl.test(maskQuotedIdentifiers(nestedScan));
}

// True when a plpgsql EXECUTE command expression itself selects its command
// conditionally (CASE/COALESCE/NULLIF) rather than evaluating to one
// unconditional SQL string. `maskForRenameScan` blanks the EXECUTE expression
// in the enclosing body, so conditional flow inside the expression has to be
// checked against the expression text directly.
function expressionHasConditionalFlow(expression) {
  const { masked } = maskForRenameScan(expression, false);
  const scan = maskQuotedIdentifiers(maskSqlStandardFunctionBodies(masked));
  return /\b(?:CASE|WHEN|THEN|ELSE|COALESCE|NULLIF)\b/i.test(scan);
}

const DATA_PRECHECK_ACKNOWLEDGEMENT = /^schema-guard:\s*data-precheck(?:\s+(.*))?$/i;

// Parse a single comment line as a data pre-check acknowledgement:
//   -- schema-guard: data-precheck <reason>
// A one-line block comment (`/* schema-guard: data-precheck <reason> */`) is
// accepted too. The reason is required and must be non-empty.
function parseDataPrecheckAcknowledgement(line) {
  let body = line.trim();
  if (body.startsWith('--')) {
    body = body.slice(2).trim();
  } else if (body.startsWith('/*') && body.endsWith('*/')) {
    body = body.slice(2, -2).trim();
  } else {
    return null;
  }
  const match = DATA_PRECHECK_ACKNOWLEDGEMENT.exec(body);
  if (!match) return null;
  const reason = (match[1] ?? '').trim();
  if (reason.length === 0) return { acknowledged: false, invalid: true, reason: '' };
  return { acknowledged: true, reason };
}

// The acknowledgement comment immediately before the statement starting at
// `start` (within [start, end) of `code`). `masked` is `code` with comments
// and non-executed literals blanked, so the first non-whitespace character is
// the statement's first executable token. The comment must be on its own line
// directly above that token.
function dataPrecheckAcknowledgementForStatement(code, masked, start, end) {
  let statementStart = start;
  while (statementStart < end && /\s/.test(masked[statementStart])) statementStart++;
  if (statementStart >= end) return null;

  let lineStart = statementStart;
  while (
    lineStart > 0 &&
    code[lineStart - 1] !== '\n' &&
    code[lineStart - 1] !== '\r'
  ) {
    lineStart--;
  }
  // The statement must begin its line; an acknowledgement does not carry over
  // to a second statement on the same line.
  if (code.slice(lineStart, statementStart).trim().length > 0) return null;
  if (lineStart === 0) return null;

  let previousEnd;
  if (code[lineStart - 1] === '\n') {
    previousEnd = code[lineStart - 2] === '\r' ? lineStart - 2 : lineStart - 1;
  } else {
    previousEnd = lineStart - 1;
  }
  let previousStart = previousEnd;
  while (
    previousStart > 0 &&
    code[previousStart - 1] !== '\n' &&
    code[previousStart - 1] !== '\r'
  ) {
    previousStart--;
  }
  const acknowledgement = parseDataPrecheckAcknowledgement(
    code.slice(previousStart, previousEnd)
  );
  return acknowledgement ? { ...acknowledgement, commentOffset: previousStart } : null;
}

// Statements that can fail on real data even though they are not immediate
// data-loss statements: creating a unique index over an existing table (fails
// on duplicates), changing an existing column's type (fails on values that do
// not cast), and adding a foreign key to an existing table (fails on orphan
// rows). A table created earlier in the same migration has no production rows
// yet, so operations on it do not need this pre-check. `createdTables` is
// shared across top-level statements and executed DO/EXECUTE bodies so the
// exemption follows migration execution order. `allowCreate` is false while
// scanning a conditional or exception-handled body: tables created there may
// already exist with production rows and must not enter the shared set.
function collectDataPrecheckFindings(
  code,
  lineOf,
  inCodeBody = false,
  findings = [],
  createdTables = new Set(),
  allowCreate = true
) {
  const { masked, bodies } = maskForRenameScan(code, inCodeBody);
  // SQL-standard BEGIN ATOMIC bodies are stored in pg_proc, not executed by
  // the migration; mask them so they neither register tables nor emit findings.
  const maskedSql = maskSqlStandardFunctionBodies(masked);
  const scan = maskQuotedIdentifiers(maskedSql);

  const orderedBodies = bodies
    .map((body, order) => ({
      body,
      order,
      position: body.synthetic ? (body.start ?? body.map[0] ?? 0) : body.start,
    }))
    .sort((a, b) => a.position - b.position || a.order - b.order);
  let nextBody = 0;

  const scanNestedBody = (body, shareCreatedTables) => {
    if (body.synthetic) {
      if (body.code.trim().length === 0) return;
      const last = body.map.length - 1;
      // Only a provably unconditional, fully known EXECUTE command string can
      // create a row-free table. Conditional expressions (CASE/COALESCE),
      // unresolved concatenations and format placeholders may target an
      // existing table or populate rows, and extra synthetic scopes are not
      // themselves executed migration command text.
      const syntheticAllowCreate =
        allowCreate &&
        body.commandExpression === true &&
        !body.unresolved &&
        !body.hasPlaceholder &&
        !body.unresolvedEscapeClause &&
        !body.conditional;
      collectDataPrecheckFindings(
        body.code,
        body.map.length === 0
          ? lineOf
          : (index) => lineOf(body.map[Math.min(index, last)]),
        true,
        findings,
        createdTables,
        syntheticAllowCreate
      );
      return;
    }

    const text = code.slice(body.start, body.end);
    const decoded = body.stringLiteral
      ? decodeStringBodyWithMap(text, body)
      : null;
    const bodyCode = decoded ? decoded.code : text;
    if (bodyCode.length === 0) return;
    const bodyLineOf = decoded
      ? (index) =>
          lineOf(body.start + decoded.map[Math.min(index, decoded.map.length - 1)])
      : (index) => lineOf(body.start + index);
    // A conditional, looped or exception-handled body may not execute its
    // CREATE TABLE on every path, so its tables must not inherit or add the
    // row-free exemption. DO bodies share the migration's created-table set;
    // non-DO (function) bodies use a private set.
    const bodyAllowCreate =
      allowCreate &&
      !body.unresolvedEscapeClause &&
      !codeBodyHasConditionalFlow(bodyCode);
    collectDataPrecheckFindings(
      bodyCode,
      bodyLineOf,
      true,
      findings,
      shareCreatedTables ? createdTables : new Set(),
      bodyAllowCreate
    );
  };

  for (const stmtSpan of splitTopLevelSpans(scan, ';')) {
    const stmtScan = scan.slice(stmtSpan.start, stmtSpan.end);
    const stmtStart = stmtSpan.start;
    const stmtEnd = stmtSpan.end;
    const statementIsDo = /^\s*DO\b/i.test(stmtScan);
    const statementFindingStart = findings.length;
    const acknowledgement = dataPrecheckAcknowledgementForStatement(
      code,
      maskedSql,
      stmtStart,
      stmtEnd
    );

    if (acknowledgement?.invalid) {
      findings.push({
        line: lineOf(acknowledgement.commentOffset),
        kind: 'INVALID DATA PRE-CHECK ACKNOWLEDGEMENT (reason required)',
        text: 'schema-guard: data-precheck requires a non-empty reason',
      });
    }

    if (stmtScan.trim().length > 0) {
      const createTable =
        /\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP(?:ORARY)?|UNLOGGED)\s+)?TABLE\b/i.exec(
          stmtScan
        );
      if (
        createTable &&
        isStandaloneKeyword(stmtScan, createTable.index, createTable[0].length)
      ) {
        const keywordEnd = stmtStart + createTable.index + createTable[0].length;
        const key = unconditionalEmptyCreatedTableKey(
          maskedSql,
          keywordEnd,
          stmtEnd
        );
        if (key && allowCreate) createdTables.add(key);
      }

      const uniqueIndex = /\bCREATE\s+UNIQUE\s+INDEX\b/gi;
      let uniqueMatch;
      while ((uniqueMatch = uniqueIndex.exec(stmtScan))) {
        if (!isStandaloneKeyword(stmtScan, uniqueMatch.index, uniqueMatch[0].length)) {
          continue;
        }
        const keywordStart = stmtStart + uniqueMatch.index;
        const table = createUniqueIndexTableAt(
          maskedSql,
          keywordStart + uniqueMatch[0].length
        );
        // A partial unique index has no ALTER TABLE ... ADD CONSTRAINT UNIQUE
        // equivalent, so it cannot be rewritten to satisfy the pre-check; its
        // migration must do the duplicate cleanup ahead of the build. Keep
        // flagging full unique indexes, which can be table constraints.
        const partialIndex = spanHasKeywordToken(
          maskedSql,
          keywordStart,
          stmtEnd,
          'WHERE'
        );
        if (
          (!table || !createdTables.has(table.key)) &&
          !(table && partialIndex)
        ) {
          findings.push({
            line: lineOf(keywordStart),
            kind: 'CREATE UNIQUE INDEX (needs a data pre-check)',
            precheck: true,
            text: normalizedSpanText(code, keywordStart, stmtEnd),
          });
        }
        break;
      }

      const alterTable = /\bALTER\s+(?:FOREIGN\s+)?TABLE\b/i.exec(stmtScan);
      if (
        alterTable &&
        isStandaloneKeyword(stmtScan, alterTable.index, alterTable[0].length)
      ) {
        const head = alterTableHeadAt(
          maskedSql,
          stmtStart + alterTable.index
        );
        if (head && !createdTables.has(head.key)) {
          const actionsScan = scan.slice(head.actionStart, stmtEnd);
          for (const clauseSpan of splitTopLevelSpans(actionsScan, ',')) {
            const clauseStart = head.actionStart + clauseSpan.start;
            const clauseEnd = head.actionStart + clauseSpan.end;
            const first = tokenAt(maskedSql, clauseStart);

            if (first.token === 'ADD') {
              let token = tokenAt(maskedSql, first.end);
              if (token.token === 'CONSTRAINT') {
                const name = tokenAt(maskedSql, token.end);
                if (!isIdentifierToken(name.token)) continue;
                token = tokenAt(maskedSql, name.end);
              }
              if (
                token.token === 'FOREIGN' &&
                tokenAt(maskedSql, token.end).token === 'KEY'
              ) {
                findings.push({
                  line: lineOf(first.start),
                  kind: 'ADD FOREIGN KEY (needs a data pre-check)',
                  precheck: true,
                  text: normalizedSpanText(code, first.start, clauseEnd),
                });
              }
              continue;
            }

            if (first.token !== 'ALTER') continue;
            let token = tokenAt(maskedSql, first.end);
            if (token.token === 'COLUMN') token = tokenAt(maskedSql, token.end);
            const columnStart = skipIfExistsClause(maskedSql, token.start);
            const column = tokenAt(maskedSql, columnStart);
            if (!isIdentifierToken(column.token)) continue;
            const action = tokenAt(maskedSql, column.end);
            let typeChange = false;
            if (action.token === 'SET') {
              const data = tokenAt(maskedSql, action.end);
              const type = tokenAt(maskedSql, data.end);
              typeChange = data.token === 'DATA' && type.token === 'TYPE';
            } else if (action.token === 'TYPE') {
              typeChange = true;
            }
            if (typeChange) {
              findings.push({
                line: lineOf(first.start),
                kind: 'ALTER COLUMN TYPE (needs a data pre-check)',
                precheck: true,
                text: normalizedSpanText(code, first.start, clauseEnd),
              });
            }
          }
        }
      }
    }

    // Execute code bodies nested in this statement at their source position so
    // createdTables follows migration order. A DO body runs at migration time
    // and shares the set; a CREATE FUNCTION body is only scanned conservatively
    // with its own scope so it cannot exempt or create real migration state.
    while (
      nextBody < orderedBodies.length &&
      orderedBodies[nextBody].position < stmtEnd
    ) {
      const { body } = orderedBodies[nextBody];
      nextBody += 1;
      scanNestedBody(body, statementIsDo);
    }

    // An acknowledgement applies only to pre-check findings from this
    // statement (including executed bodies nested in it).
    if (acknowledgement?.acknowledged) {
      for (let i = statementFindingStart; i < findings.length; i++) {
        const finding = findings[i];
        if (finding.precheck && !finding.acknowledged) {
          finding.acknowledged = true;
          finding.acknowledgementReason = acknowledgement.reason;
        }
      }
    }
  }

  // Defensive fallback for any body whose offset did not fall inside a
  // top-level statement span.
  while (nextBody < orderedBodies.length) {
    const { body } = orderedBodies[nextBody];
    nextBody += 1;
    scanNestedBody(body, true);
  }

  return findings;
}

function findDestructive(sql) {
  const findings = [];
  // Scan executable code only, recursing into code bodies and flattened EXECUTE
  // command strings, so real DROP statements are found while comments and
  // non-executed literals stay data. Deduplicate per line and kind.
  findings.push(...findDropFindings(sql));

  // Hand-written in-place renames (Prisma's diff spells a rename as DROP + ADD,
  // so this only applies to raw SQL): RENAME COLUMN, RENAME CONSTRAINT and
  // RENAME TO (table). Executable bodies are scanned separately by
  // findRenameFindings so comments and strings inside them stay data.
  findings.push(...findRenameFindings(sql));

  findClauseFindings(sql, findings);

  findings.push(
    ...collectDataPrecheckFindings(sql, (index) => lineNumberAt(sql, index))
  );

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
function findClauseFindings(sql, findings, inCodeBody = false) {
  // Only executable code is scanned: top-level statements, code bodies (DO /
  // function bodies), and EXECUTE command expressions flattened as one string.
  // Comments and non-executed string literals stay data, while quoted
  // identifiers are blanked in the keyword copy so their punctuation or names
  // cannot start a statement or look like NOT NULL.
  const { masked, bodies } = maskForRenameScan(sql, inCodeBody);
  const scan = maskQuotedIdentifiers(masked);
  for (const stmtSpan of splitTopLevelSpans(scan, ';')) {
    const stmt = scan.slice(stmtSpan.start, stmtSpan.end);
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

  // Executable bodies are separate SQL scopes: scan each on its own so comments
  // and non-executed strings inside it stay data. A flattened EXECUTE expression
  // is already SQL text; a dollar-quoted body is literal code and a
  // single-quoted body needs its quote escapes undone first.
  for (const body of bodies) {
    if (body.synthetic) {
      if (body.code.trim().length === 0) continue;
      findClauseFindings(body.code, findings, true);
      continue;
    }

    const text = sql.slice(body.start, body.end);
    const code = body.stringLiteral
      ? decodeStringBodyWithMap(text, body).code
      : text;
    if (code.length === 0) continue;
    findClauseFindings(code, findings, true);
  }
}

// Read an optional `UESCAPE 'c'` clause following a U&'...' literal starting at
// `afterQuote`, returning the escape character (or null when the clause cannot
// be resolved) and the offset after the clause. PostgreSQL accepts any Sconst
// (plain, E/e-escaped, U&-escaped, or dollar-quoted). A clause that is present
// but unresolvable still returns its span so callers can mask it and stay
// conservative.
function unicodeEscapeClauseAfter(sql, afterQuote, limit = sql.length) {
  let i = skipWhitespaceAndComments(sql, afterQuote, limit);
  if (i >= limit) return null;
  const word = IDENTIFIER_WORD.exec(sql.slice(i, Math.min(limit, i + 128)));
  if (!word || word[0].toUpperCase() !== 'UESCAPE') return null;
  i = skipWhitespaceAndComments(sql, i + word[0].length, limit);
  if (i >= limit) return { escapeChar: null, end: limit };
  const constant = readUescapeString(sql, i, limit);
  if (!constant) {
    const startsString =
      sql[i] === "'" ||
      ((sql[i] === 'E' || sql[i] === 'e') && sql[i + 1] === "'") ||
      ((sql[i] === 'U' || sql[i] === 'u') &&
        sql[i + 1] === '&' &&
        sql[i + 2] === "'") ||
      Boolean(dollarTagAt(sql, i));
    return { escapeChar: null, end: startsString ? limit : i };
  }
  return {
    escapeChar: isValidUescapeValue(constant.value) ? constant.value : null,
    end: constant.end,
  };
}

// Decode a PostgreSQL E'...' string body. Returns the decoded text plus a map
// from each decoded UTF-16 code unit back to its source offset, so a `\n` or
// `\u0020` escape does not shift the line reported for a finding.
function decodeEWithMap(text) {
  let code = '';
  const map = [];
  const append = (value, sourceIndex) => {
    for (let k = 0; k < value.length; k++) {
      code += value[k];
      map.push(sourceIndex);
    }
  };
  const simple = {
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
  };
  for (let i = 0; i < text.length; ) {
    const char = text[i];
    if (char === "'" && text[i + 1] === "'") {
      append("'", i);
      i += 2;
      continue;
    }
    if (char !== '\\' || i + 1 >= text.length) {
      append(char, i);
      i++;
      continue;
    }
    const next = text[i + 1];
    if (next === '\n') {
      // Backslash-newline is a line continuation.
      i += 2;
      continue;
    }
    if (next === '\r') {
      i += text[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (Object.hasOwn(simple, next)) {
      append(simple[next], i);
      i += 2;
      continue;
    }
    if (next === 'x') {
      let j = i + 2;
      let hex = '';
      while (j < text.length && hex.length < 2 && /[0-9A-Fa-f]/.test(text[j])) {
        hex += text[j];
        j++;
      }
      if (hex.length > 0) {
        append(String.fromCharCode(parseInt(hex, 16)), i);
        i = j;
        continue;
      }
      append('x', i);
      i += 2;
      continue;
    }
    if (/[0-7]/.test(next)) {
      let j = i + 1;
      let octal = '';
      while (j < text.length && octal.length < 3 && /[0-7]/.test(text[j])) {
        octal += text[j];
        j++;
      }
      append(String.fromCharCode(parseInt(octal, 8) & 0xff), i);
      i = j;
      continue;
    }
    if (next === 'u' || next === 'U') {
      const digits = next === 'u' ? 4 : 8;
      const hex = text.slice(i + 2, i + 2 + digits);
      if (hex.length === digits && /^[0-9A-Fa-f]+$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
          append(String.fromCodePoint(cp), i);
          i += 2 + digits;
          continue;
        }
      }
      append(next, i);
      i += 2;
      continue;
    }
    append(next, i);
    i += 2;
  }
  return { code, map };
}

// Decode a PostgreSQL U&'...' string body (default escape character `\`):
// doubled escape character for the escape character itself, `<escape>XXXX` or
// `<escape>+XXXXXX` Unicode escapes, and doubled quotes (`quote` is `'` for
// string literals and `"` for quoted identifiers). Handles surrogate pairs.
// Returns the same `{ code, map }` shape as decodeEWithMap.
function decodeUnicodeEscapesWithMap(text, escapeChar = '\\', quote = "'") {
  let code = '';
  const map = [];
  const append = (value, sourceIndex) => {
    for (let k = 0; k < value.length; k++) {
      code += value[k];
      map.push(sourceIndex);
    }
  };
  const readEscape = (at) => {
    const next = at + escapeChar.length;
    if (text.startsWith(escapeChar, next)) {
      return { kind: 'escaped', length: escapeChar.length * 2 };
    }
    const plus = text[next] === '+';
    const hexStart = next + (plus ? 1 : 0);
    const digits = plus ? 6 : 4;
    const hex = text.slice(hexStart, hexStart + digits);
    if (hex.length !== digits || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff) return null;
    return { kind: 'codepoint', cp, length: hexStart + digits - at };
  };
  for (let i = 0; i < text.length; ) {
    if (quote && text.startsWith(quote + quote, i)) {
      append(quote, i);
      i += quote.length * 2;
      continue;
    }
    if (!text.startsWith(escapeChar, i)) {
      append(text[i], i);
      i++;
      continue;
    }
    const escape = readEscape(i);
    if (escape?.kind === 'escaped') {
      append(escapeChar, i);
      i += escape.length;
      continue;
    }
    if (escape?.kind === 'codepoint') {
      let cp = escape.cp;
      let consumed = escape.length;
      if (cp >= 0xd800 && cp <= 0xdbff && text.startsWith(escapeChar, i + consumed)) {
        const low = readEscape(i + consumed);
        if (low?.kind === 'codepoint' && low.cp >= 0xdc00 && low.cp <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (low.cp - 0xdc00);
          consumed += low.length;
        }
      }
      if (!(cp >= 0xd800 && cp <= 0xdfff)) {
        append(String.fromCodePoint(cp), i);
        i += consumed;
        continue;
      }
    }
    // Not a valid escape sequence; keep the escape character so no text hides.
    append(escapeChar, i);
    i += escapeChar.length;
  }
  return { code, map };
}

// Decode any string-literal body collected by maskForRenameScan according to its
// PostgreSQL escape kind (E-string, U& Unicode string, or ordinary string).
function decodeStringBodyWithMap(text, body) {
  if (body.escapes) return decodeEWithMap(text);
  if (body.unicodeEscapes) {
    return decodeUnicodeEscapesWithMap(text, body.escapeCharacter ?? '\\');
  }
  return decodeDoubledQuotesWithMap(text);
}

function unescapeE(text) {
  return decodeEWithMap(text).code;
}

function unescapeEWithMap(text) {
  return decodeEWithMap(text);
}

function decodeDoubledQuotesWithMap(text) {
  let code = '';
  const map = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "'" && text[i + 1] === "'") {
      code += "'";
      map.push(i);
      i++;
    } else {
      code += text[i];
      map.push(i);
    }
  }
  return { code, map };
}

const sql = readInput();

if (!sql || sql.trim().length === 0) {
  console.error('schema-destructive-guard: empty input — upstream migration diff likely failed.');
  process.exit(2);
}

const ignoreDataPrechecks = process.argv.slice(2).includes('--ignore-data-prechecks');
const allFindings = findDestructive(sql).filter(
  (finding) => !(ignoreDataPrechecks && finding.precheck)
);
const acknowledged = allFindings.filter(
  (finding) => finding.precheck && finding.acknowledged
);
const findings = allFindings.filter(
  (finding) => !(finding.precheck && finding.acknowledged)
);

if (acknowledged.length > 0) {
  console.error('schema-destructive-guard: acknowledged data pre-check finding(s):');
  for (const f of acknowledged) {
    const where = f.line ? `line ${f.line}` : 'statement';
    console.error(
      `  [acknowledged] [${f.kind}] (${where}): ${f.text} — ${f.acknowledgementReason}`
    );
  }
}

if (findings.length === 0) {
  if (acknowledged.length === 0) {
    console.log('schema-destructive-guard: no destructive statements found.');
  } else {
    console.log(
      `schema-destructive-guard: no destructive statements found (${acknowledged.length} data pre-check finding(s) acknowledged).`
    );
  }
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
