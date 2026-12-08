#!/usr/bin/env node
/**
 * Static i18n key audit.
 *
 * The UI renders every string through `t('key', 'English fallback')`. When a
 * key is missing from `en/translation.json`, i18next silently falls back to the
 * English default, so the only way to notice is reading the English UI in a
 * non-English locale. This tool extracts every statically-known key used by the
 * frontend/shared UI code and writes the committed used-key manifest.
 *
 * The companion spec (`libraries/nestjs-libraries/src/ai/defaults/i18n-guard.spec.ts`)
 * fails CI when a used key is absent from `en` — closing the hole that let ~1700
 * keys drift out of the catalogs.
 *
 * Usage:
 *   node tools/codegen/collect-i18n-keys.mjs           # rewrite the manifest
 *   node tools/codegen/collect-i18n-keys.mjs --check    # verify it is current
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../..');

export const MANIFEST_PATH = path.join(
  REPO_ROOT,
  'libraries/react-shared-libraries/src/translation/i18n-used-keys.json'
);

/** Directories whose strings ship in the UI. Specs/fixtures are skipped. */
export const DEFAULT_SCAN_DIRS = [
  'apps/frontend/src',
  'libraries/react-shared-libraries/src',
  'apps/extension/src',
];

const SKIP_FILE = /(\.spec\.|\.test\.|\.stories\.|\.d\.ts$|__mocks__)/;

const isStringLiteral = (node) =>
  !!node &&
  (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

const literalText = (node) => (isStringLiteral(node) ? node.text : null);

function walk(dir, files) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      walk(full, files);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !SKIP_FILE.test(full)
    ) {
      files.push(full);
    }
  }
}

/**
 * Collect statically-known translation keys.
 *
 * Recognised call shapes:
 *   t('key', 'Fallback', params?)     (identifier bound to useT/getT)
 *   i18next.t('key', { defaultValue })
 *   <Input translationKey="key" />
 *
 * Keys passed as variables/template literals with substitutions are skipped —
 * they cannot be enumerated statically.
 *
 * @returns {{ keys: string[], details: Map<string, { sites: string[], fallbacks: string[] }> }}
 */
export function collectUsedI18nKeys({ root = REPO_ROOT, dirs = DEFAULT_SCAN_DIRS } = {}) {
  const files = [];
  for (const dir of dirs) walk(path.join(root, dir), files);

  const details = new Map();
  const record = (key, fallback, file, line) => {
    let entry = details.get(key);
    if (!entry) {
      entry = { sites: [], fallbacks: [] };
      details.set(key, entry);
    }
    if (entry.sites.length < 3) entry.sites.push(`${path.relative(root, file)}:${line}`);
    if (fallback && !entry.fallbacks.includes(fallback)) entry.fallbacks.push(fallback);
  };

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isTranslationCall =
          !!callee &&
          ((ts.isIdentifier(callee) && callee.text === 't') ||
            (ts.isPropertyAccessExpression(callee) &&
              callee.name.text === 't' &&
              ts.isIdentifier(callee.expression) &&
              (callee.expression.text === 'i18next' || callee.expression.text === 'i18n')));
        if (isTranslationCall) {
          const key = literalText(node.arguments[0]);
          if (key) {
            record(
              key,
              literalText(node.arguments[1]) || '',
              file,
              source.getLineAndCharacterOfPosition(node.getStart()).line + 1
            );
          }
        }
      }
      if (
        ts.isJsxAttribute(node) &&
        node.name.getText(source) === 'translationKey'
      ) {
        const init = node.initializer;
        if (init && ts.isStringLiteral(init)) {
          record(
            init.text,
            '',
            file,
            source.getLineAndCharacterOfPosition(node.getStart()).line + 1
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  return { keys: [...details.keys()].sort(), details };
}

export function readManifest(manifestPath = MANIFEST_PATH) {
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

export function writeManifest(keys, manifestPath = MANIFEST_PATH) {
  fs.writeFileSync(manifestPath, JSON.stringify(keys, null, 2) + '\n');
}

function main() {
  const check = process.argv.includes('--check');
  const { keys } = collectUsedI18nKeys();
  if (check) {
    const current = readManifest();
    const added = keys.filter((key) => !current.includes(key));
    const removed = current.filter((key) => !keys.includes(key));
    if (added.length || removed.length) {
      console.error(
        `i18n used-key manifest is stale — run node tools/codegen/collect-i18n-keys.mjs\n` +
          `  missing from manifest: ${added.join(', ') || '—'}\n` +
          `  no longer used: ${removed.join(', ') || '—'}`
      );
      process.exit(1);
    }
    console.log(`i18n used-key manifest is current (${keys.length} keys).`);
    return;
  }
  writeManifest(keys);
  console.log(`Wrote ${keys.length} keys to ${path.relative(REPO_ROOT, MANIFEST_PATH)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main();
}
