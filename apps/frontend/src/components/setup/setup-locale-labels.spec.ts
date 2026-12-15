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

// Setup wizard labels and messages that used to hold the English value in every
// non-English catalog. `setup_step_vpn` is excluded: "VPN" is intentionally not
// translated. The AI-step keys are covered by KAN-129's catalog work.
const localizedKeys = [
  'skip',
  'finish_setup',
  'finishing',
  'setup_complete_failed',
  'setup_help_support',
  'setup_step_storage',
];

describe('setup wizard locale labels', () => {
  it('translates the shared setup labels and messages in all 15 non-English locales', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of localizedKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
      expect(catalog.setup_complete_failed, `${locale} support address`).toContain(
        'support@postmill.ai',
      );
    }
  });
});
