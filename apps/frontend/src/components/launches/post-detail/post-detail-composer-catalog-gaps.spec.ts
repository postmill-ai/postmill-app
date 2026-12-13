import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;

const key = 'feature_not_available_on_plan';

describe('post-detail composer plan-unavailable catalog gap', () => {
  it('provides the 402 message in every locale with no placeholders', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);
    const english = readCatalog('en');
    expect(english[key]).toBe(
      'This feature is not available on your plan — upgrade to unlock it.',
    );

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      expect(catalog[key], `${locale} ${key} placeholders`).not.toMatch(
        /{{[^}]+}}/,
      );
      if (locale !== 'en') {
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
          english[key],
        );
      }
    }
  });
});
