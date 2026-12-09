import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales'
);

// Every label the Sentry feedback widget renders. `cancel` and `remove` already
// exist in all catalogs; the rest are owned by this form.
const keys = [
  'report_a_problem',
  'help_and_report_a_problem',
  'what_happened',
  'what_happened_and_what_did_you_expect',
  'feedback_required',
  'send_report',
  'feedback_confirm',
  'thank_you_for_your_report',
  'add_a_screenshot',
  'remove_screenshot',
  'feedback_highlight',
  'feedback_hide',
  'feedback_empty_message',
  'feedback_no_client',
  'feedback_timeout',
  'feedback_forbidden',
  'feedback_generic_error',
];

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

describe('Feedback translation catalogs', () => {
  const english = readCatalog('en');

  it('ships every feedback key in all 16 catalogs', () => {
    const locales = fs
      .readdirSync(localeRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }
    }
  });

  it('translates every feedback key outside en', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      if (locale === 'en') continue;
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
          english[key]
        );
      }
    }
  });
});
