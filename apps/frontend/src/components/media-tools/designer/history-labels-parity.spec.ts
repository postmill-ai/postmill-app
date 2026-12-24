import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { HISTORY_LABEL_DEFAULTS } from './history-labels';

/**
 * History labels are stable keys resolved at render time through
 * `t('designer_history_' + key, HISTORY_LABEL_DEFAULTS[key])`. This spec is
 * the guard for that contract:
 * - every string literal a call site can push/commit must be a known key, so
 *   no history entry can silently render untranslated (the review finding
 *   that made labels translatable in the first place);
 * - every catalog must carry a translated entry for every key.
 */

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string): Record<string, string> => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
);

const srcRoot = path.resolve(__dirname, '../../..');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.spec\.|\.test\./.test(entry.name)) out.push(p);
  }
  return out;
}

/** Balanced-paren scan for `name(...)` call spans. */
function callSpans(src: string, name: string): [number, number][] {
  const spans: [number, number][] = [];
  let i = 0;
  while (true) {
    const idx = src.indexOf(name + '(', i);
    if (idx === -1) break;
    // skip type/method declarations like `pushHistory: (label) =>`
    const lineStart = src.lastIndexOf('\n', idx) + 1;
    if (/^\s*(pushHistory|commitElementGesture|commitActivePage|commitVideoOutput)\s*:/.test(src.slice(lineStart, idx + name.length))) {
      i = idx + name.length;
      continue;
    }
    let depth = 0;
    let j = idx + name.length;
    let inStr: string | null = null;
    let esc = false;
    for (; j < src.length; j++) {
      const c = src[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === inStr) inStr = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) { j++; break; } }
    }
    spans.push([idx, j]);
    i = j;
  }
  return spans;
}

/** Offset ranges of top-level comma-separated arguments between parens. */
function argRanges(src: string, openParen: number, closeParen: number): [number, number][] {
  const ranges: [number, number][] = [];
  let depth = 0;
  let start = openParen + 1;
  let inStr: string | null = null;
  let esc = false;
  for (let j = openParen + 1; j < closeParen; j++) {
    const c = src[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { ranges.push([start, j]); start = j + 1; }
  }
  if (src.slice(start, closeParen).trim()) ranges.push([start, closeParen]);
  return ranges;
}

/** Every string literal a call site can pass as a history label. */
function pushedLabels(): { file: string; labels: string[] }[] {
  const found: { file: string; labels: string[] }[] = [];
  const literal = /'((?:[^'\\]|\\.)*)'/g;
  for (const file of walk(srcRoot)) {
    const src = fs.readFileSync(file, 'utf8');
    const labels: string[] = [];
    for (const name of ['pushHistory', 'replaceElements', 'commitElementGesture', 'commitActivePage', 'commitVideoOutput'] as const) {
      for (const [cs, ce] of callSpans(src, name)) {
        const args = argRanges(src, cs + name.length, ce - 1);
        if (!args.length) continue;
        const [as, ae] = name === 'pushHistory'
          ? args[0]
          : name === 'replaceElements'
            ? args[2]
            : name === 'commitElementGesture'
              ? args[1]
              : args[args.length - 1];
        if (as === undefined || ae === undefined) continue;
        let argText = src.slice(as, ae);
        // history-labels.ts provides the defaults map itself; its literals
        // are declarations, not pushes.
        if (file.endsWith('history-labels.ts')) continue;
        // ternary conditions like `mode === 'video' ? … : …` carry
        // discriminator literals, not labels — strip them.
        argText = argText
          .replace(/[=!]==?\s*'[^']*'/g, '')
          .replace(/\b(?:includes|startsWith|endsWith)\('[^']*'\)/g, '');
        let m;
        while ((m = literal.exec(argText))) labels.push(m[1]);
      }
    }
    if (labels.length) found.push({ file: path.relative(srcRoot, file), labels });
  }
  return found;
}

describe('history label keys', () => {
  it('keeps the store baselines and generic fallback as keys', () => {
    for (const key of ['open', 'new', 'edit'] as const) {
      expect(HISTORY_LABEL_DEFAULTS[key], key).toBeTruthy();
    }
  });

  it('only ever pushes keys that exist in the defaults map', () => {
    const files = pushedLabels();
    expect(files.length).toBeGreaterThan(0);
    for (const { file, labels } of files) {
      for (const label of labels) {
        expect(
          HISTORY_LABEL_DEFAULTS[label as keyof typeof HISTORY_LABEL_DEFAULTS],
          `${file}: unmapped history label '${label}'`,
        ).toBeTruthy();
      }
    }
  });

  it('has a translated catalog entry for every key in every locale', () => {
    // Brand/product names stay identical across locales by design, and a few
    // loanwords genuinely match English in some languages (id "Edit").
    const sameAsEnglishOk: Record<string, string[] | true> = {
      magic_grab: true,
      pathfinder: ['de', 'es', 'fr', 'id', 'it', 'nl', 'pl', 'pt', 'ru', 'tr', 'vi'],
      edit: ['id'],
    };
    const english = readCatalog('en');
    const catalogs: Record<string, Record<string, string>> = {};
    for (const locale of fs.readdirSync(localeRoot)) catalogs[locale] = readCatalog(locale);
    for (const key of Object.keys(HISTORY_LABEL_DEFAULTS)) {
      const catalogKey = `designer_history_${key}`;
      expect(english[catalogKey], `en ${catalogKey}`).toBeTruthy();
      const ok = sameAsEnglishOk[key];
      for (const [locale, catalog] of Object.entries(catalogs)) {
        if (locale === 'en') continue;
        expect(catalog[catalogKey], `${locale} ${catalogKey}`).toBeTruthy();
        if (ok === true || (Array.isArray(ok) && ok.includes(locale))) continue;
        expect(catalog[catalogKey], `${locale} ${catalogKey} is translated`)
          .not.toBe(english[catalogKey]);
      }
    }
  });
});
