import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;

const expectedEnglish: Record<string, string> = {
  ai_tool_repurpose: 'Repurpose',
  ai_tool_translate: 'Translate',
  ai_tool_ab_variants: 'A/B Variants',
};

// KAN-1000: the Content Tools tab labels were selected through a key map, so
// the static i18n guard never saw them and all three keys were missing from
// every catalog. Lock the translations in.
describe('Content Tools tab label catalogs', () => {
  it('has a translated label in every locale', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const [key, english] of Object.entries(expectedEnglish)) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale === 'en') {
          expect(catalog[key], `${locale} ${key}`).toBe(english);
        } else {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english);
        }
      }
    }
  });
});
