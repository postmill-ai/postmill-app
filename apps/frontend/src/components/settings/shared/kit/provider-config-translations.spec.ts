import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

// KAN-335: these provider-settings strings already existed in `en` but held the
// English copy in every UI locale, so the provider connect/save panel and the
// Replicate language field rendered English everywhere. Lock in the translated
// values so a future catalog edit cannot silently restore the English copy.
const localeRoot = path.resolve(
  __dirname,
  '../../../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const englishStrings = {
  test_success: 'Connection successful',
  test_failure: 'Connection failed — check your credentials',
  connection_failed: 'Connection failed',
  save_test_failed: 'The connection test failed, so nothing was saved.',
  save_anyway: 'Save anyway',
  config_key_hint:
    'New here? Create an account and get your API key from the provider, then paste it below.',
  config_keys_link: 'Where do I get my API key?',
  config_docs_link: 'Docs',
  visit_website: 'Visit website',
  badge_easiest_start: 'Easiest to start',
  badge_free_tier: 'Free tier available',
  language_auto_detect: 'Auto-detect',
};

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, unknown>;

describe('provider settings translations', () => {
  it('ships exactly the supported UI locales', () => {
    expect(fs.readdirSync(localeRoot).sort()).toEqual(
      [...SUPPORTED_LANGUAGES].sort(),
    );
    expect(SUPPORTED_LANGUAGES).toHaveLength(16);
  });

  it.each(SUPPORTED_LANGUAGES)(
    '%s localizes the provider connect/save strings',
    (locale) => {
      const catalog = readCatalog(locale);

      for (const [key, english] of Object.entries(englishStrings)) {
        expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
        expect(
          String(catalog[key]).trim().length,
          `${locale}:${key} is not empty`,
        ).toBeGreaterThan(0);
        if (locale === 'en') {
          expect(catalog[key], `${locale}:${key}`).toBe(english);
        } else {
          expect(catalog[key], `${locale}:${key} is translated`).not.toBe(
            english,
          );
        }
      }
    },
  );
});
