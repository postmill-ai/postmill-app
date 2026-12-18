import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales'
);
const locales = fs.readdirSync(localeRoot).sort();
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

const keys = ['campaign_copy_missing_media', 'campaign_copy_failed_drafts'];

const render = async (locale: string, key: string, counts: number[]) => {
  const instance = i18next.createInstance();
  await instance.init({
    lng: locale,
    fallbackLng: false,
    defaultNS: 'translation',
    resources: { [locale]: { translation: readCatalog(locale) } },
  });
  return counts.map((count) => instance.t(key, { count }));
};

describe('campaign copy count plurals', () => {
  it('covers every locale', () => {
    expect(locales).toEqual([
      'ar',
      'de',
      'en',
      'es',
      'fr',
      'id',
      'it',
      'ja',
      'ko',
      'nl',
      'pl',
      'pt',
      'ru',
      'tr',
      'vi',
      'zh',
    ]);
  });

  it.each(locales)('%s covers every CLDR category for both keys', (locale) => {
    const catalog = readCatalog(locale);
    const english = readCatalog('en');
    const categories = new Intl.PluralRules(locale).resolvedOptions()
      .pluralCategories;

    for (const key of keys) {
      expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      for (const category of categories) {
        const categoryKey = `${key}_${category}`;
        expect(catalog[categoryKey], `${locale} ${categoryKey}`).toBeTruthy();
        if (locale !== 'en') {
          expect(catalog[categoryKey], `${locale} ${categoryKey}`).not.toBe(
            english[categoryKey]
          );
        }
      }
    }
  });

  it.each([
    {
      locale: 'ru',
      key: 'campaign_copy_missing_media',
      counts: [1, 2, 5],
      expected: [
        '1 черновик скопирован без изображения, которого больше нет',
        '2 черновика скопировано без изображений, которых больше нет',
        '5 черновиков скопировано без изображений, которых больше нет',
      ],
    },
    {
      locale: 'pl',
      key: 'campaign_copy_missing_media',
      counts: [1, 2, 5],
      expected: [
        '1 szkic został skopiowany bez obrazu, który już nie istnieje',
        '2 szkice zostały skopiowane bez obrazów, które już nie istnieją',
        '5 szkiców zostało skopiowanych bez obrazów, które już nie istnieją',
      ],
    },
    {
      locale: 'ar',
      key: 'campaign_copy_missing_media',
      counts: [1, 2, 3],
      expected: [
        'تم نسخ 1 مسودة دون صورة لم تعد موجودة',
        'تم نسخ 2 مسودتين دون صور لم تعد موجودة',
        'تم نسخ 3 مسودات دون صور لم تعد موجودة',
      ],
    },
  ])(
    'renders $locale missing-media forms with real i18next',
    async ({ locale, key, counts, expected }) => {
      expect(await render(locale, key, counts)).toEqual(expected);
    }
  );

  it.each([
    {
      locale: 'en',
      counts: [1, 2],
      expected: ['1 draft could not be copied', '2 drafts could not be copied'],
    },
    {
      locale: 'ru',
      counts: [1, 2, 5],
      expected: [
        'Не удалось скопировать 1 черновик',
        'Не удалось скопировать 2 черновика',
        'Не удалось скопировать 5 черновиков',
      ],
    },
    {
      locale: 'pl',
      counts: [1, 2, 5],
      expected: [
        'Nie udało się skopiować 1 szkicu',
        'Nie udało się skopiować 2 szkiców',
        'Nie udało się skopiować 5 szkiców',
      ],
    },
    {
      locale: 'ar',
      counts: [1, 2, 3],
      expected: [
        'تعذر نسخ 1 مسودة',
        'تعذر نسخ 2 مسودتين',
        'تعذر نسخ 3 مسودات',
      ],
    },
  ])(
    'renders $locale failed-draft forms with real i18next',
    async ({ locale, counts, expected }) => {
      expect(await render(locale, 'campaign_copy_failed_drafts', counts)).toEqual(
        expected
      );
    }
  );
});
