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
const placeholders = (value: string) => [...value.matchAll(/{{([^}]+)}}/g)]
  .map((match) => match[1])
  .sort();

// Strings that were already rendered through t() before their catalog entries
// existed (tracked in KAN-237) — the fallback English reached every user.
const keys = [
  'designer',
  'new_design_aria',
  'channels_load_failed',
  'channels_no_data',
  'view_channel',
];
const english = readCatalog('en');

describe('translation catalog gaps', () => {
  it('provides the previously missing strings in every locale', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }
      expect(
        placeholders(catalog.view_channel),
        `${locale} view_channel placeholders`,
      ).toEqual(placeholders(english.view_channel));
    }
  });
});
