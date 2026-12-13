import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales'
);

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

const keys = ['upload_save_partial', 'upload_save_failed'];
const english = readCatalog('en');

describe('save-media notices', () => {
  it('has every notice translated in every locale with matching placeholders', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(
          placeholders(catalog[key]),
          `${locale} ${key} placeholders`
        ).toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key]
          );
        }
      }
    }
  });
});
