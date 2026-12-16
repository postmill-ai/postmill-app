import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const locales = fs.readdirSync(localeRoot).sort();
const readCatalogSource = (locale: string) =>
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8');
const readCatalog = (locale: string) =>
  JSON.parse(readCatalogSource(locale)) as Record<string, string>;
const english = readCatalog('en');
const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

const translatedKeys = [
  'no_channel',
  'channels_needing_details',
  'n_selected_count',
  'customize_for_platform',
  'platform_details',
  'select_all',
  'using_same_text_as_all_channels',
  'apply_channel_changes_before_saving',
];

const pluralCases = [
  {
    locale: 'ar',
    counts: [0, 1, 2, 3, 11, 100],
    postExpected: [
      'النشر إلى · 0 قنوات',
      'النشر إلى · 1 قناة',
      'النشر إلى · 2 قناتين',
      'النشر إلى · 3 قنوات',
      'النشر إلى · 11 قناةً',
      'النشر إلى · 100 قناة',
    ],
    platformExpected: [
      'يحتاج Dribbble إلى 0 تفاصيل',
      'يحتاج Dribbble إلى 1 تفصيل',
      'يحتاج Dribbble إلى 2 تفصيلين',
      'يحتاج Dribbble إلى 3 تفاصيل',
      'يحتاج Dribbble إلى 11 تفصيلًا',
      'يحتاج Dribbble إلى 100 تفصيل',
    ],
    clearExpected: [
      'لن يُنشر هذا المنشور في 0 قنوات محددة. ستبقى حساباتك متصلة بـ Postmill.',
      'لن يُنشر هذا المنشور في 1 قناة محددة. ستبقى حساباتك متصلة بـ Postmill.',
      'لن يُنشر هذا المنشور في 2 قناتين محددتين. ستبقى حساباتك متصلة بـ Postmill.',
      'لن يُنشر هذا المنشور في 3 قنوات محددة. ستبقى حساباتك متصلة بـ Postmill.',
      'لن يُنشر هذا المنشور في 11 قناةً محددة. ستبقى حساباتك متصلة بـ Postmill.',
      'لن يُنشر هذا المنشور في 100 قناة محددة. ستبقى حساباتك متصلة بـ Postmill.',
    ],
  },
  {
    locale: 'pl',
    counts: [1, 2, 5, 1.5],
    postExpected: [
      'Opublikuj w · 1 kanale',
      'Opublikuj w · 2 kanałach',
      'Opublikuj w · 5 kanałach',
      'Opublikuj w · 1.5 kanale',
    ],
    platformExpected: [
      'Dribbble wymaga 1 szczegółu',
      'Dribbble wymaga 2 szczegółów',
      'Dribbble wymaga 5 szczegółów',
      'Dribbble wymaga 1.5 szczegółu',
    ],
    clearExpected: [
      'Ten post nie zostanie opublikowany w 1 wybranym kanale. Twoje konta pozostaną połączone z Postmill.',
      'Ten post nie zostanie opublikowany w 2 wybranych kanałach. Twoje konta pozostaną połączone z Postmill.',
      'Ten post nie zostanie opublikowany w 5 wybranych kanałach. Twoje konta pozostaną połączone z Postmill.',
      'Ten post nie zostanie opublikowany w 1.5 wybranym kanale. Twoje konta pozostaną połączone z Postmill.',
    ],
  },
  {
    locale: 'ru',
    counts: [1, 2, 5, 1.5],
    postExpected: [
      'Опубликовать в · 1 канале',
      'Опубликовать в · 2 каналах',
      'Опубликовать в · 5 каналах',
      'Опубликовать в · 1.5 канале',
    ],
    platformExpected: [
      'Для Dribbble требуется 1 дополнительная деталь',
      'Для Dribbble требуются 2 дополнительные детали',
      'Для Dribbble требуются 5 дополнительных деталей',
      'Для Dribbble требуется 1.5 дополнительной детали',
    ],
    clearExpected: [
      'Эта публикация не будет отправлена в 1 выбранный канал. Ваши аккаунты останутся подключены к Postmill.',
      'Эта публикация не будет отправлена в 2 выбранные канала. Ваши аккаунты останутся подключены к Postmill.',
      'Эта публикация не будет отправлена в 5 выбранных каналов. Ваши аккаунты останутся подключены к Postmill.',
      'Эта публикация не будет отправлена в 1.5 выбранного канала. Ваши аккаунты останутся подключены к Postmill.',
    ],
  },
];

describe('composer channel localization', () => {
  it('contains translated channel labels and every required plural category', () => {
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      const source = readCatalogSource(locale);
      for (const key of [
        'all_channels',
        'search_channels',
        'no_channels_found',
        'clear_channels_from_post_title',
        ...translatedKeys,
      ]) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }
      for (const key of [
        'all_channels',
        'more_channels',
        'post_channels',
        'no_channel',
      ]) {
        expect(
          source.match(new RegExp(`^  "${key}":`, 'gm')),
          `${locale} ${key} occurs once`,
        ).toHaveLength(1);
      }
      if (locale !== 'en') {
        for (const key of translatedKeys) {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key],
          );
        }
      }
      for (const key of translatedKeys) {
        expect(placeholders(catalog[key]), `${locale} ${key}`).toEqual(
          placeholders(english[key]),
        );
      }

      for (const key of [
        'platform_needs_details_one',
        'platform_needs_details_other',
        'clear_channels_from_post_description_one',
        'clear_channels_from_post_description_other',
      ]) {
        expect(catalog[key], `${locale} ${key} English parity`).toBeTruthy();
      }

      const categories = new Intl.PluralRules(locale).resolvedOptions()
        .pluralCategories;
      for (const category of categories) {
        const postKey = `post_to_channels_${category}`;
        const platformKey = `platform_needs_details_${category}`;
        const clearKey = `clear_channels_from_post_description_${category}`;
        expect(catalog[postKey], `${locale} ${postKey}`).toContain('{{count}}');
        expect(catalog[platformKey], `${locale} ${platformKey}`).toBeTruthy();
        expect(placeholders(catalog[platformKey]), `${locale} ${platformKey}`).toEqual([
          'count',
          'platform',
        ]);
        expect(catalog[clearKey], `${locale} ${clearKey}`).toContain('{{count}}');
        if (locale !== 'en') {
          expect(catalog[platformKey], `${locale} ${platformKey}`).not.toBe(
            english[platformKey],
          );
          expect(catalog[clearKey], `${locale} ${clearKey}`).not.toBe(
            english[clearKey],
          );
        }
      }
      for (const key of [
        'edit_content',
        'click_to_exit_global_editing',
        'remove_channel',
        'search_channels_label',
        'platform_needs_one_detail',
        'platform_needs_details',
      ]) {
        expect(catalog[key], `${locale} obsolete ${key}`).toBeUndefined();
      }
      for (const key of [
        'remove_platform_from_post_title',
        'remove_platform_from_post_description',
      ]) {
        expect(placeholders(catalog[key]), `${locale} ${key}`).toEqual(
          placeholders(english[key]),
        );
      }
    }

    const french = readCatalog('fr');
    expect(french.edit_channels).toBe('Modifier les canaux');
    expect(french.add_channels).toBe('Ajouter des canaux');
    expect(french.more_channels).toBe('Plus de canaux');
    expect(french.post_channels).toBe('Canaux de la publication');
  });

  it.each(pluralCases)(
    'renders every $locale plural form with real i18next',
    async ({
      locale,
      counts,
      postExpected,
      platformExpected,
      clearExpected,
    }) => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: 'en',
        defaultNS: 'translation',
        resources: { [locale]: { translation: readCatalog(locale) } },
      });

      counts.forEach((count, index) => {
        expect(instance.t('post_to_channels', { count })).toBe(
          postExpected[index],
        );
        expect(
          instance.t('platform_needs_details', {
            count,
            platform: 'Dribbble',
          }),
        ).toBe(platformExpected[index]);
        expect(
          instance.t('clear_channels_from_post_description', { count }),
        ).toBe(clearExpected[index]);
      });
    },
  );

  it.each([
    {
      locale: 'es',
      expected: [
        '0 seleccionados',
        '1 seleccionado',
        '2 seleccionados',
        '5 seleccionados',
      ],
    },
    {
      locale: 'fr',
      expected: [
        '0 sélectionné',
        '1 sélectionné',
        '2 sélectionnés',
        '5 sélectionnés',
      ],
    },
    {
      locale: 'it',
      expected: [
        '0 selezionati',
        '1 selezionato',
        '2 selezionati',
        '5 selezionati',
      ],
    },
    {
      locale: 'pt',
      expected: [
        '0 selecionado',
        '1 selecionado',
        '2 selecionados',
        '5 selecionados',
      ],
    },
  ])(
    'renders the $locale picker footer count with real i18next',
    async ({ locale, expected }) => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: 'en',
        defaultNS: 'translation',
        resources: { [locale]: { translation: readCatalog(locale) } },
      });

      expect(
        [0, 1, 2, 5].map((count) => instance.t('n_selected_count', { count })),
      ).toEqual(expected);
    },
  );
});
