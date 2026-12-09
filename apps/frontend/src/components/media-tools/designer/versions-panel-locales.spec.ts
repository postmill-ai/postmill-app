import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const sourceFiles = ['versions-panel.tsx', 'version-compare-dialog.tsx'];
const panelsDirectory = path.resolve(__dirname, 'panels');
const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;
const placeholders = (value: string) => [...value.matchAll(/{{([^}]+)}}/g)]
  .map((match) => match[1])
  .sort();

// `t('…')` in the panel and `tRef.current('…')` in the compare dialog.
const panelKeys = [...new Set(sourceFiles.flatMap((file) => [
  ...fs.readFileSync(path.join(panelsDirectory, file), 'utf8')
    .matchAll(/\(\s*'(designer_[a-z0-9_]+)'/g),
].map((match) => match[1])))].sort();

const english = readCatalog('en');

// Values that are the same word in these locales, so they legitimately match English.
const identicalToEnglish: Record<string, string[]> = {
  designer_versions: ['fr'],
  designer_version_auto: ['de', 'fr'],
  designer_version_untitled: ['de', 'fr'],
};

describe('Versions panel locale catalogs', () => {
  it('extracts every designer key used by the panel and compare dialog', () => {
    expect(panelKeys.length).toBeGreaterThanOrEqual(27);
    expect(panelKeys).toContain('designer_save_version');
    expect(panelKeys).toContain('designer_restore_version');
    expect(panelKeys).toContain('designer_restore_version_title');
    expect(panelKeys).toContain('designer_restore_version_confirm');
    expect(panelKeys).toContain('designer_restore_failed');
    expect(panelKeys).toContain('designer_delete_version_title');
    expect(panelKeys).toContain('designer_delete_version_confirm');
    expect(panelKeys).toContain('designer_compare_version');
    expect(panelKeys).toContain('designer_preview_version');
    expect(panelKeys).toContain('designer_compare_current');
    expect(panelKeys).toContain('designer_compare_saved');
    expect(panelKeys).toContain('designer_current_preview_unavailable');
    expect(panelKeys).toContain('designer_rendering_preview');
    expect(panelKeys).toContain('designer_restoring_version');
    expect(panelKeys).toContain('designer_version_preview_failed');
    expect(panelKeys).toContain('designer_version_preview_unavailable');
    expect(panelKeys).toContain('designer_version_untitled_short');
  });

  it.each(SUPPORTED_LANGUAGES)('%s has every panel key translated', (locale) => {
    const catalog = readCatalog(locale);
    for (const key of panelKeys) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(String(catalog[key]).trim().length, `${locale}:${key} is nonempty`).toBeGreaterThan(0);
      expect(placeholders(catalog[key]), `${locale}:${key} placeholders`)
        .toEqual(placeholders(english[key]));
      if (locale !== 'en' && !(identicalToEnglish[key] ?? []).includes(locale)) {
        expect(catalog[key], `${locale}:${key} is translated`).not.toBe(english[key]);
      }
    }
  });
});
