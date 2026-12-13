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

describe('uploader save-failure translation', () => {
  const assertLocalized = (key: string) => {
    const english = readCatalog('en');
    expect(english[key]).toBeTruthy();

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      if (locale !== 'en') {
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
          english[key],
        );
      }
    }
  };

  it('resolves the save-failure keys in every UI locale', () => {
    assertLocalized('upload_save_failed');
    assertLocalized('upload_save_partial');
  });

  it('keeps the partial-save placeholders in every locale', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const placeholder of ['{{saved}}', '{{total}}', '{{files}}']) {
        expect(
          catalog.upload_save_partial,
          `${locale} upload_save_partial ${placeholder}`,
        ).toContain(placeholder);
      }
    }
  });
});
