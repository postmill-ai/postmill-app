import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const localeRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../libraries/react-shared-libraries/src/translation/locales'
);

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

const locales = fs.readdirSync(localeRoot);
const english = readCatalog('en');

describe('post-unmount upload notice translations', () => {
  it('localizes both notice variants with a files placeholder in every catalog', () => {
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of [
        'upload_finished_after_composer_closed',
        'upload_finished_after_view_closed',
      ]) {
        const value = catalog[key];
        expect(value, `${locale} ${key}`).toBeTruthy();
        expect(value, `${locale} names the saved files`).toContain('{{files}}');
        if (locale !== 'en') {
          expect(value, `${locale} ${key} is translated`).not.toBe(
            english[key]
          );
        }
      }
      expect(
        catalog.open_in_files,
        `${locale} open_in_files`
      ).toBeTruthy();
    }
  });

  it('names Files in the English notices', () => {
    expect(english.upload_finished_after_composer_closed).toMatch(/Files/);
    expect(english.upload_finished_after_view_closed).toMatch(/Files/);
    expect(english.open_in_files).toBe('Open in Files');
  });
});
