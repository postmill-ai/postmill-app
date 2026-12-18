import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;

const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

const locales = fs
  .readdirSync(localeRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const SINGLE_KEYS = [
  'delay_after',
  'right_after',
  'custom_delay_option',
  'custom_delay_invalid',
  'custom_delay_maximum',
  'custom_delay_label',
  'delay_unit',
  'hours',
  'custom_delay_limit_hint',
  'set_delay',
  'comment_estimated_post_time',
  'comments_not_posted_to_platforms',
];

const PLURAL_KEYS = ['delay_hours_value', 'delay_minutes_value'];

const pluralSuffixes = (locale: string): string[] => {
  if (locale === 'ar') {
    return ['zero', 'one', 'two', 'few', 'many', 'other'];
  }
  if (locale === 'ru' || locale === 'pl') {
    return ['one', 'few', 'many', 'other'];
  }
  return ['one', 'other'];
};

const english = readCatalog('en');

describe('comment delay translation catalogs', () => {
  it('ships the same 16 catalogs', () => {
    expect(locales).toEqual([
      'ar',
      'de',
      'en',
      'es',
      'fr',
      'id',
      'it',
      'ja',
      'ko',
      'nl',
      'pl',
      'pt',
      'ru',
      'tr',
      'vi',
      'zh',
    ]);
  });

  it('has every delay string translated in every catalog with its placeholders intact', () => {
    for (const locale of locales) {
      const catalog = readCatalog(locale);

      for (const key of SINGLE_KEYS) {
        const value = catalog[key];
        expect(value, `${locale} ${key} is missing`).toBeTruthy();
        expect(placeholders(value), `${locale} ${key} placeholders`).toEqual(
          placeholders(english[key]),
        );
        if (locale !== 'en') {
          expect(value, `${locale} ${key} is still English`).not.toBe(
            english[key],
          );
        }
      }
    }
  });

  it('has the complete plural forms and keeps {{count}} in every form', () => {
    for (const locale of locales) {
      const catalog = readCatalog(locale);
      const suffixes = pluralSuffixes(locale);

      for (const key of PLURAL_KEYS) {
        for (const suffix of suffixes) {
          const form = `${key}_${suffix}`;
          const value = catalog[form];
          expect(value, `${locale} ${form} is missing`).toBeTruthy();
          expect(placeholders(value), `${locale} ${form} placeholders`).toEqual(
            ['count'],
          );
          if (locale !== 'en') {
            expect(value, `${locale} ${form} is still English`).not.toBe(
              english[`${key}_other`],
            );
          }
        }
      }
    }
  });
});
