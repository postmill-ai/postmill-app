import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales'
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
) as Record<string, unknown>;

const english = readCatalog('en');
const keys = ['analytics_insights_tabs', 'more_insights_tabs'] as const;

describe('Insights tab translations', () => {
  it('matches the English accessibility labels used by the component', () => {
    expect(english.analytics_insights_tabs).toBe('Insights sections');
    expect(english.more_insights_tabs).toBe('More insights tabs');
  });

  it.each(SUPPORTED_LANGUAGES)('%s has nonempty localized accessibility labels', (locale) => {
    const catalog = readCatalog(locale);
    for (const key of keys) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(String(catalog[key]).trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      if (locale !== 'en') {
        expect(catalog[key], `${locale}:${key} is translated`).not.toBe(english[key]);
      }
    }
  });
});
