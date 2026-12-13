import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;
const placeholders = (value: string) => [...value.matchAll(/{{([^}]+)}}/g)]
  .map((match) => match[1])
  .sort();

const keys = [
  'designer_change_format_for',
  'designer_use_automatic_format',
  'postmill_design',
  'designer_n_formats_matched_one',
  'designer_n_formats_matched_other',
  'remove_design',
  'designer_manual_format',
  'change_format',
  'good_to_check',
  'designer_platform_has_no_format',
  'designer_add_platform_format',
  'designer_every_platform_fits',
];

describe('Designer attachment translation catalogs', () => {
  it('contains every string with matching placeholders in all 16 locales', () => {
    const locales = fs.readdirSync(localeRoot);
    const english = readCatalog('en');
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
      }
    }
  });

  it('uses singular and plural match counts', async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'en',
      resources: { en: { translation: readCatalog('en') } },
    });

    expect(instance.t('designer_n_formats_matched', { count: 1 }))
      .toBe('1 platform format matched');
    expect(instance.t('designer_n_formats_matched', { count: 2 }))
      .toBe('2 platform formats matched');
  });
});
