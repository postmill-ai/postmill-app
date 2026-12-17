import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const locales = fs.readdirSync(localeRoot).sort();
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

describe('selected channel count plurals', () => {
  it.each(locales)('%s has every plural category and a non-English translation', (locale) => {
    const catalog = readCatalog(locale);
    const english = readCatalog('en');
    const categories = new Intl.PluralRules(locale).resolvedOptions()
      .pluralCategories;

    for (const category of categories) {
      const key = `selected_channels_count_${category}`;
      expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      if (locale !== 'en') {
        expect(catalog[key], `${locale} ${key}`).not.toBe(english[key]);
      }
    }
  });

  it.each([
    {
      locale: 'en',
      counts: [1, 2, 5, 11],
      expected: ['1 channel', '2 channels', '5 channels', '11 channels'],
    },
    {
      locale: 'ru',
      counts: [1, 2, 5, 11],
      expected: ['1 канал', '2 канала', '5 каналов', '11 каналов'],
    },
    {
      locale: 'pl',
      counts: [1, 2, 5, 11],
      expected: ['1 kanał', '2 kanały', '5 kanałów', '11 kanałów'],
    },
    {
      locale: 'ar',
      counts: [1, 2, 5, 11],
      expected: ['قناة واحدة', 'قناتان', '5 قنوات', '11 قناة'],
    },
  ])(
    'renders $locale forms with real i18next',
    async ({ locale, counts, expected }) => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: 'en',
        defaultNS: 'translation',
        resources: { [locale]: { translation: readCatalog(locale) } },
      });

      expect(counts.map((count) => instance.t('selected_channels_count', { count }))).toEqual(
        expected
      );
    }
  );
});
