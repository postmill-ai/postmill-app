import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const locales = fs.readdirSync(localeRoot).filter((locale) =>
  fs.existsSync(path.join(localeRoot, locale, 'translation.json')),
);
const counts = [0, 1, 2, 3, 5, 11, 100];
const keys = [
  'before_post_accounts_ready',
  'before_post_too_many_media',
];

describe('Before you post translation catalogs', () => {
  it('has all 16 locale catalogs', () => {
    expect(locales).toHaveLength(16);
  });

  it.each(locales)('resolves plural categories for %s', async (locale) => {
    const translation = JSON.parse(
      fs.readFileSync(
        path.join(localeRoot, locale, 'translation.json'),
        'utf8',
      ),
    ) as Record<string, string>;
    const instance = i18next.createInstance();
    await instance.init({
      lng: locale,
      fallbackLng: 'en',
      defaultNS: 'translation',
      resources: { [locale]: { translation } },
    });

    for (const key of keys) {
      for (const count of counts) {
        const value = instance.t(key, { count, platform: 'Platform' });
        expect(value).toBeTruthy();
        expect(value).not.toBe(key);
        expect(value.startsWith(`${key}_`)).toBe(false);
      }
    }
  });

  it('uses singular and plural account wording in English', async () => {
    const translation = JSON.parse(
      fs.readFileSync(path.join(localeRoot, 'en', 'translation.json'), 'utf8'),
    ) as Record<string, string>;
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'en',
      defaultNS: 'translation',
      resources: { en: { translation } },
    });

    expect(instance.t('before_post_accounts_ready', { count: 1 })).toBe(
      '1 account ready',
    );
    expect(instance.t('before_post_accounts_ready', { count: 2 })).toBe(
      '2 accounts ready',
    );
  });
});
