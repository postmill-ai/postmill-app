import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;

const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

// The social previews used to ship invented engagement and relative-time copy.
// The fix retired these keys in every catalog; keep them from creeping back.
const RETIRED_KEYS = [
  'comment_count_20',
  'comment_count_4',
  'like_count_8',
  'repost_count_8',
  'follower_count_2871',
  'reply_count_1',
  'bullet_first_degree',
  'you_and_12_others',
];

const locales = fs
  .readdirSync(localeRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

describe('social preview metadata catalogs', () => {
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

  it('has the status/date header key with matching placeholders in every catalog', () => {
    const english = readCatalog('en');

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      const value = catalog.preview_post_status_date;

      expect(value, `${locale} preview_post_status_date is missing`).toBeTruthy();
      expect(
        placeholders(value),
        `${locale} preview_post_status_date placeholders`,
      ).toEqual(placeholders(english.preview_post_status_date));
    }
  });

  it('does not ship the retired invented engagement keys', () => {
    for (const locale of locales) {
      const catalog = readCatalog(locale);

      for (const key of RETIRED_KEYS) {
        expect(catalog[key], `${locale} ${key} should be deleted`).toBeUndefined();
      }
    }
  });
});
