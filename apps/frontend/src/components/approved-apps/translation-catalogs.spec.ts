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

const key = 'are_you_sure_revoke_access';
const englishValue = 'Are you sure you want to revoke access for {{name}}?';

describe('approved apps translation catalogs', () => {
  it('localizes the revoke-access confirmation in every locale', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const value = readCatalog(locale)[key];
      expect(value, `${locale} ${key}`).toBeTruthy();
      expect(value, `${locale} ${key} keeps its placeholder`).toContain('{{name}}');
      if (locale === 'en') {
        expect(value, `${locale} ${key}`).toBe(englishValue);
      } else {
        expect(value, `${locale} ${key} is translated`).not.toBe(englishValue);
      }
    }
  });
});
