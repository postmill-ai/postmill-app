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

const english = readCatalog('en');

// Copy changed or introduced by the four-step wizard. `setup_step_extras` is
// checked for presence only: "Extras (optional)" is already correct German.
const translatedKeys = [
  'setup_title',
  'setup_intro',
  'setup_step_channels',
  'setup_step_brand',
  'setup_step_llm',
  'setup_llm_title',
  'required',
];
const presenceOnlyKeys = ['setup_step_extras'];

describe('setup wizard translation catalogs', () => {
  it('localizes the renamed step labels and AI title in every non-English locale', () => {
    expect(fs.readdirSync(localeRoot)).toHaveLength(16);

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of [...translatedKeys, ...presenceOnlyKeys]) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }
      if (locale === 'en') continue;
      for (const key of translatedKeys) {
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
      }
    }
  });
});
