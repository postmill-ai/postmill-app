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
  it('resolves upload_save_failed in every UI locale', () => {
    const english = readCatalog('en');
    expect(english.upload_save_failed).toBe(
      'Could not save the uploaded media.',
    );

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      expect(catalog.upload_save_failed, `${locale} upload_save_failed`).toBeTruthy();
      if (locale !== 'en') {
        expect(
          catalog.upload_save_failed,
          `${locale} upload_save_failed is translated`,
        ).not.toBe(english.upload_save_failed);
      }
    }
  });
});
