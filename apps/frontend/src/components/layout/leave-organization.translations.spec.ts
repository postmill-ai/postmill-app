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

const english: Record<string, string> = {
  leave_organization: 'Leave organization',
  leaving_organization: 'Leaving organization…',
  leave_organization_confirm:
    'Leave this organization? You will lose access to its posts, media, and settings.',
  leave_organization_failed: 'Could not leave the organization',
};

describe('leave organization translation catalogs', () => {
  it('localizes the leave-organization flow in every locale', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const [key, englishValue] of Object.entries(english)) {
        const value = catalog[key];
        expect(value, `${locale} ${key}`).toBeTruthy();
        if (locale === 'en') {
          expect(value, `${locale} ${key}`).toBe(englishValue);
        } else {
          expect(value, `${locale} ${key} is translated`).not.toBe(englishValue);
        }
      }
    }
  });
});
