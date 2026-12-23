import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';
import { TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS } from '@postmill-ai/helpers/utils/template.store.submission.retention';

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
  const interpolateRetention = (value: string) =>
    value
      .replaceAll('{{days}}', String(TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image))
      .replaceAll('{{videoDays}}', String(TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video));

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
      ).toEqual(['days', 'videoDays']);
      expect(interpolateRetention(value)).toContain(
        String(TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image),
      );
      expect(interpolateRetention(value)).toContain(
        String(TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video),
      );
      expect(interpolateRetention(value)).not.toContain('{{');
    }
  });
});
