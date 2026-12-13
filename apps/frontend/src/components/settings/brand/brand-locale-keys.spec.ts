import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;

const expectedEnglish = {
  color_palette: 'Your brand colors',
  brand_enforcement_description_v2: "When on, you'll get a gentle heads-up before saving a design that uses colors or fonts outside your brand.",
};

describe('Brand Kit catalog keys', () => {
  it('keeps the Brand Kit color and enforcement strings in every locale', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const [key, english] of Object.entries(expectedEnglish)) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale === 'en') {
          expect(catalog[key], 'en uses American spelling').toBe(english);
          expect(catalog[key]).not.toMatch(/colour/i);
        } else {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english);
        }
      }
    }
  });
});
