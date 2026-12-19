import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The used-key audit must see keys rendered through aliases of `useT()` /
// `useTranslation().t`; otherwise a component can look fully localized while
// every one of its keys silently falls back to English in every locale.

interface KeyAuditor {
  collectUsedI18nKeys: (options?: { root?: string; dirs?: string[] }) => {
    keys: string[];
  };
}

let root: string;
let collectUsedI18nKeys: KeyAuditor['collectUsedI18nKeys'];

const WORKTREE_ROOT = path.resolve(__dirname, '../../../../..');

const writeSource = (relativePath: string, content: string) => {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-i18n-keys-'));
  const auditor = (await import(
    pathToFileURL(
      path.join(WORKTREE_ROOT, 'tools/codegen/collect-i18n-keys.mjs'),
    ).href
  )) as KeyAuditor;
  collectUsedI18nKeys = auditor.collectUsedI18nKeys;
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const collect = () =>
  collectUsedI18nKeys({ root, dirs: ['apps/frontend/src'] }).keys;

describe('collectUsedI18nKeys', () => {
  it('finds keys called through a useT() alias', () => {
    writeSource(
      'apps/frontend/src/alias.tsx',
      `export const Alias = () => {
        const translate = useT();
        return translate('alias_key', 'Alias fallback');
      };`,
    );
    expect(collect()).toContain('alias_key');
  });

  it('finds keys called through destructured and property-bound useTranslation()', () => {
    writeSource(
      'apps/frontend/src/use-translation.tsx',
      `export const Bound = () => {
        const { t: translate } = useTranslation();
        const bound = useTranslation().t;
        return [
          translate('destructured_key', 'Destructured'),
          bound('property_key', 'Property'),
          useTranslation().t('direct_property_key', 'Direct property'),
          useT()('direct_factory_key', 'Direct factory'),
        ];
      };`,
    );
    const keys = collect();
    expect(keys).toEqual(
      expect.arrayContaining([
        'destructured_key',
        'property_key',
        'direct_property_key',
        'direct_factory_key',
      ]),
    );
  });

  it('keeps the existing t(), i18next.t(), i18n.t() and translationKey shapes', () => {
    writeSource(
      'apps/frontend/src/existing.tsx',
      `export const Existing = () => {
        t('plain_key', 'Plain');
        i18next.t('i18next_key', { defaultValue: 'I18next' });
        i18n.t('i18n_key', 'I18n');
        return <Input translationKey="jsx_key" />;
      };`,
    );
    expect(collect()).toEqual(
      expect.arrayContaining([
        'plain_key',
        'i18next_key',
        'i18n_key',
        'jsx_key',
      ]),
    );
  });

  it('resolves shadowed label tables in the lexical scope of the call', () => {
    writeSource(
      'apps/frontend/src/shadowed-table.tsx',
      `const copy = { title: ['outer_shadow_key', 'Outer'] };
      export const Outer = () => t(copy.title[0], copy.title[1]);
      export const Inner = () => {
        const copy = { title: ['inner_shadow_key', 'Inner'] };
        return t(copy.title[0], copy.title[1]);
      };`,
    );
    expect(collect()).toEqual(
      expect.arrayContaining(['outer_shadow_key', 'inner_shadow_key']),
    );
  });

  it('resolves an inner table declared before the outer binding and ignores unused outer tables', () => {
    writeSource(
      'apps/frontend/src/shadowed-order.tsx',
      `export const Inner = () => {
        const copy = { title: ['inner_first_shadow_key', 'Inner'] };
        return t(copy.title[0], copy.title[1]);
      };
      const copy = { title: ['outer_first_shadow_key', 'Outer'] };
      export const Outer = () => t(copy.title[0], copy.title[1]);
      const unused = { title: ['unused_outer_shadow_key', 'Unused'] };`,
    );
    const keys = collect();
    expect(keys).toEqual(
      expect.arrayContaining(['inner_first_shadow_key', 'outer_first_shadow_key']),
    );
    expect(keys).not.toContain('unused_outer_shadow_key');
  });

  it('resolves nested block shadowing and restores the outer table afterward', () => {
    writeSource(
      'apps/frontend/src/shadowed-block.tsx',
      `const copy = { title: ['outer_block_shadow_key', 'Outer'] };
      export const Nested = () => {
        {
          const copy = { title: ['inner_block_shadow_key', 'Inner'] };
          t(copy.title[0], copy.title[1]);
        }
        return t(copy.title[0], copy.title[1]);
      };`,
    );
    expect(collect()).toEqual(
      expect.arrayContaining(['outer_block_shadow_key', 'inner_block_shadow_key']),
    );
  });

  it('does not treat an unrelated translate() function or dynamic keys as i18n calls', () => {
    writeSource(
      'apps/frontend/src/unrelated.tsx',
      `const translate = (value: string) => value;
      export const Unrelated = ({ key }: { key: string }) => [
        translate('not_an_i18n_key'),
        i18next.t(key),
      ];`,
    );
    const keys = collect();
    expect(keys).not.toContain('not_an_i18n_key');
  });
});
