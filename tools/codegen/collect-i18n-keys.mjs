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
 * Resolve the keys of a `[key, fallback]` label table.
 *
 * Screens that render a list from data keep their labels in tables such as
 * `const ADDON_COPY = { storage: { title: ['extra_storage', 'Extra storage'] } }`
 * and call `t(copy.title[0], copy.title[1])` or `t(TABLE[id][0], TABLE[id][1])`.
 * The first argument is not a literal, so the call used to be skipped and the
 * keys never reached the `en` catalog (and no guard could see them). Walk the
 * expression back to its table and harvest every first element of a 2-string
 * tuple. Returns `[{ key, fallback }]`.
 */
function tableKeysFromExpression(
  node,
  scopes,
  found = [],
  seen = new Set(),
  depth = 0
) {
  if (!node || depth > 8) return found;
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isNumericLiteral(node)
  ) {
    return found;
  }
  if (ts.isArrayLiteralExpression(node)) {
    const elements = node.elements;
    if (
      elements.length >= 2 &&
      isStringLiteral(elements[0]) &&
      isStringLiteral(elements[1])
    ) {
      found.push({ key: elements[0].text, fallback: elements[1].text });
      return found;
    }
    for (const element of elements) {
      tableKeysFromExpression(element, scopes, found, seen, depth + 1);
    }
    return found;
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property)) {
        tableKeysFromExpression(property.initializer, scopes, found, seen, depth + 1);
      } else if (ts.isShorthandPropertyAssignment(property)) {
        tableKeysFromExpression(property.name, scopes, found, seen, depth + 1);
      }
    }
    return found;
  }
  // `TABLE[id][0]`, `TABLE[id]?.title[0]`, `copy.title[0]` — drop the accessor
  // chain and keep resolving the base expression.
  if (
    ts.isElementAccessExpression(node) ||
    ts.isPropertyAccessExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node))
  ) {
    return tableKeysFromExpression(node.expression, scopes, found, seen, depth + 1);
  }
  if (ts.isConditionalExpression(node)) {
    tableKeysFromExpression(node.whenTrue, scopes, found, seen, depth + 1);
    tableKeysFromExpression(node.whenFalse, scopes, found, seen, depth + 1);
    return found;
  }
  // `X ?? 'fallback'`: the right side is not a table, but resolving the left is
  // worthwhile (and the right side is just a literal).
  if (ts.isBinaryExpression(node)) {
    return tableKeysFromExpression(node.left, scopes, found, seen, depth + 1);
  }
  if (ts.isIdentifier(node)) {
    const initializer = resolveDeclaration(node, scopes);
    if (initializer && !seen.has(initializer)) {
      seen.add(initializer);
      tableKeysFromExpression(initializer, scopes, found, seen, depth + 1);
    }
  }
  return found;
}

/** Nodes that introduce a lexical scope for `let`/`const` bindings. */
const isLexicalScope = (node) =>
  ts.isSourceFile(node) ||
  ts.isModuleBlock(node) ||
  ts.isBlock(node) ||
  ts.isCaseBlock(node) ||
  ts.isForStatement(node) ||
  ts.isForInStatement(node) ||
  ts.isForOfStatement(node);

/** Nodes that introduce a scope for `var` bindings. */
const isVarScope = (node) =>
  ts.isSourceFile(node) || ts.isModuleBlock(node) || ts.isFunctionLike(node);

const isDeclarationScope = (node) =>
  isLexicalScope(node) || isVarScope(node);

/** Find the nearest enclosing scope that owns a variable declaration. */
function declarationScope(node) {
  const blockScoped =
    (ts.getCombinedNodeFlags(node) & ts.NodeFlags.BlockScoped) !== 0;
  const isScope = blockScoped ? isLexicalScope : isVarScope;
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (isScope(scope)) return scope;
  }
  return undefined;
}

/**
 * Collect the file's `const name = <initializer>` bindings per scope.
 * Keeping declarations scoped (instead of a single file-wide map) lets
 * resolution follow shadowing: a function-local table must not resolve to an
 * outer binding with the same name.
 */
function collectDeclarations(source) {
  const scopes = new Map();
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const scope = declarationScope(node);
      if (scope) {
        let declarations = scopes.get(scope);
        if (!declarations) {
          declarations = new Map();
          scopes.set(scope, declarations);
        }
        if (!declarations.has(node.name.text)) {
          declarations.set(node.name.text, node.initializer);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return scopes;
}

/** Resolve an identifier to the nearest enclosing declaration in scope. */
function resolveDeclaration(identifier, scopes) {
  const name = identifier.text;
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    if (!isDeclarationScope(scope)) continue;
    const initializer = scopes.get(scope)?.get(name);
    if (initializer) return initializer;
  }
  return undefined;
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
 *   t(TABLE[id][0], TABLE[id][1])     (2-string label tables, see below)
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
    const scopes = collectDeclarations(source);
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
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          if (key) {
            record(key, literalText(node.arguments[1]) || '', file, line);
          } else {
            for (const entry of tableKeysFromExpression(
              node.arguments[0],
              scopes
            )) {
              record(entry.key, entry.fallback, file, line);
            }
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
