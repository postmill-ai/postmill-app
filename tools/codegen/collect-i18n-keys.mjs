#!/usr/bin/env node
/**
 * Static i18n key audit.
 *
 * The UI renders every string through `t('key', 'English fallback')`. When a
 * key is missing from `en/translation.json`, i18next silently falls back to the
 * English default, so the only way to notice is reading the English UI in a
 * non-English locale. This tool extracts every statically-known key used by the
 * frontend/shared UI code and audits them against the en catalog.
 *
 * The companion spec (`libraries/nestjs-libraries/src/ai/defaults/i18n-guard.spec.ts`)
 * runs this extractor directly and fails CI when a used key is absent from `en`
 * — closing the hole that let ~1700 keys drift out of the catalogs. There is no
 * committed manifest on purpose: it would conflict with every parallel UI PR.
 *
 * Usage:
 *   node tools/codegen/collect-i18n-keys.mjs           # audit used keys against en
 *   node tools/codegen/collect-i18n-keys.mjs --list    # print the used keys
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../..');

export const EN_CATALOG_PATH = path.join(
  REPO_ROOT,
  'libraries/react-shared-libraries/src/translation/locales/en/translation.json'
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

const TRANSLATION_FACTORY_NAMES = new Set(['useT', 'getT', 'useTranslation']);

const isTranslationFactoryCall = (node) =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  TRANSLATION_FACTORY_NAMES.has(node.expression.text);

/**
 * Find local names bound to a translation function, e.g.
 *   const translate = useT();
 *   const translate = useTranslation().t;
 *   const { t: translate } = useTranslation();
 * `t` itself is handled separately so unbound `t(...)` calls keep working.
 */
function collectTranslationAliases(source) {
  const aliases = new Set();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        const init = node.initializer;
        const isFactoryAlias =
          !!init &&
          ((ts.isCallExpression(init) &&
            ts.isIdentifier(init.expression) &&
            (init.expression.text === 'useT' || init.expression.text === 'getT')) ||
            (ts.isPropertyAccessExpression(init) &&
              init.name.text === 't' &&
              isTranslationFactoryCall(init.expression)));
        if (isFactoryAlias) aliases.add(node.name.text);
      } else if (
        ts.isObjectBindingPattern(node.name) &&
        isTranslationFactoryCall(node.initializer)
      ) {
        for (const element of node.name.elements) {
          if (!ts.isIdentifier(element.name)) continue;
          const prop = element.propertyName;
          if (!prop || (ts.isIdentifier(prop) && prop.text === 't')) {
            aliases.add(element.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return aliases;
}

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
 *   translate('key', 'Fallback')      (any identifier bound to useT/getT,
 *                                      useTranslation().t, or destructured
 *                                      `const { t: translate } = useTranslation()`)
 *   i18next.t('key', { defaultValue })
 *   useTranslation().t('key', 'Fallback')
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
    const aliases = collectTranslationAliases(source);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isTranslationCall =
          !!callee &&
          ((ts.isIdentifier(callee) && (callee.text === 't' || aliases.has(callee.text))) ||
            (ts.isPropertyAccessExpression(callee) &&
              callee.name.text === 't' &&
              ((ts.isIdentifier(callee.expression) &&
                (callee.expression.text === 'i18next' ||
                  callee.expression.text === 'i18n' ||
                  aliases.has(callee.expression.text))) ||
                (ts.isCallExpression(callee.expression) &&
                  isTranslationFactoryCall(callee.expression)))) ||
            (ts.isCallExpression(callee) && isTranslationFactoryCall(callee)));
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

function main() {
  const list = process.argv.includes('--list');
  const { keys } = collectUsedI18nKeys();
  if (list) {
    console.log(keys.join('\n'));
    return;
  }
  const en = JSON.parse(fs.readFileSync(EN_CATALOG_PATH, 'utf8'));
  const pluralSuffixes = ['_zero', '_one', '_two', '_few', '_many', '_other'];
  const resolves = (key) =>
    key in en || pluralSuffixes.some((suffix) => `${key}${suffix}` in en);
  const unresolved = keys.filter((key) => !resolves(key));
  if (unresolved.length) {
    console.error(
      `i18n used-key audit failed — ${unresolved.length} key(s) have no en entry:\n  ${unresolved.join(', ')}`
    );
    process.exit(1);
  }
  console.log(`i18n used-key audit passed (${keys.length} keys).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main();
}
