import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const dialogSource = fs.readFileSync(path.join(__dirname, 'sell-design-dialog.tsx'), 'utf8');
const failureKeys = [...new Set(
  [...dialogSource.matchAll(/\bt\('(sell_(?:error|job_error)_[^']+)'/g)].map((match) => match[1]),
)].sort();
const localeRoot = path.resolve(
  __dirname,
  '../../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;

describe('Sell Design failure copy catalogs', () => {
  const english = readCatalog('en');
  const retentionKeys = [
    'sell_error_store_validation_unknown',
    'sell_error_store_validation_expired',
  ];

  it('extracts every failure copy key used by the dialog', () => {
    expect(failureKeys).toContain('sell_error_handler_unavailable');
    expect(failureKeys.length).toBeGreaterThanOrEqual(13);
  });

  it.each(SUPPORTED_LANGUAGES)('%s localizes every failure copy key', (locale) => {
    const catalog = readCatalog(locale);
    for (const key of failureKeys) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(String(catalog[key]).trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      if (locale !== 'en') {
        expect(catalog[key], `${locale}:${key} is untranslated`).not.toBe(english[key]);
      }
    }
  });

  it.each(SUPPORTED_LANGUAGES)('%s interpolates the shared retention window', (locale) => {
    const catalog = readCatalog(locale);
    for (const key of retentionKeys) {
      const value = catalog[key];
      expect(
        [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort(),
        `${locale}:${key} placeholders`,
      ).toEqual(['retention']);
    }
  });

  it.each(SUPPORTED_LANGUAGES)('%s catalogs the retention plural forms', (locale) => {
    const catalog = readCatalog(locale);
    const pluralKeys = Object.keys(english).filter((key) =>
      key.startsWith('sell_retention_days_')
      || key.startsWith('sell_retention_video_days_'),
    );
    expect(pluralKeys.length).toBeGreaterThanOrEqual(4);
    for (const key of pluralKeys) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(catalog[key], `${locale}:${key}`).toContain('{{count}}');
    }
  });

  it.each(SUPPORTED_LANGUAGES)('%s catalogs the retention window wrapper', (locale) => {
    const catalog = readCatalog(locale);
    expect(catalog.sell_retention_window).toBeTypeOf('string');
    expect(
      [...catalog.sell_retention_window.matchAll(/{{([^}]+)}}/g)]
        .map((match) => match[1])
        .sort(),
    ).toEqual(['days', 'videoDays']);
  });
});
