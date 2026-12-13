import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

const english = readCatalog('en');

describe('Transloadit save-media notices', () => {
  it('localizes every notice in every locale', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of [
        'upload_save_failed',
        'upload_save_partial',
        'upload_save_partial_refused',
      ]) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`).toEqual(
          placeholders(english[key])
        );
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key]
          );
        }
      }
    }
  });
});
