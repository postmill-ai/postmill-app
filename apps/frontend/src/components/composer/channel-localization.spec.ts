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
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;
const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

const pluralCases = [
  {
    locale: 'ar',
    counts: [0, 1, 2, 3, 11, 100],
    expected: [
      'النشر إلى · 0 قنوات',
      'النشر إلى · 1 قناة',
      'النشر إلى · 2 قناتين',
      'النشر إلى · 3 قنوات',
      'النشر إلى · 11 قناةً',
      'النشر إلى · 100 قناة',
    ],
  },
  {
    locale: 'pl',
    counts: [1, 2, 5, 1.5],
    expected: [
      'Opublikuj w · 1 kanale',
      'Opublikuj w · 2 kanałach',
      'Opublikuj w · 5 kanałach',
      'Opublikuj w · 1.5 kanale',
    ],
  },
  {
    locale: 'ru',
    counts: [1, 2, 5, 1.5],
    expected: [
      'Опубликовать в · 1 канале',
      'Опубликовать в · 2 каналах',
      'Опубликовать в · 5 каналах',
      'Опубликовать в · 1.5 канале',
    ],
  },
];

describe('composer channel localization', () => {
  it('contains the channel labels and every required plural category in all catalogs', () => {
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of [
        'all_channels',
        'search_channels',
        'no_channels_found',
      ]) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }

      const categories = new Intl.PluralRules(locale).resolvedOptions()
        .pluralCategories;
      for (const category of categories) {
        const key = `post_to_channels_${category}`;
        expect(catalog[key], `${locale} ${key}`).toContain('{{count}}');
      }
      for (const key of [
        'channel_settings',
        'edit_content',
        'click_to_exit_global_editing',
      ]) {
        expect(catalog[key], `${locale} obsolete ${key}`).toBeUndefined();
      }
      for (const key of [
        'remove_platform_from_post_title',
        'remove_platform_from_post_description',
      ]) {
        expect(placeholders(catalog[key]), `${locale} ${key}`).toEqual(
          placeholders(readCatalog('en')[key]),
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
    async ({ locale, counts, expected }) => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: 'en',
        defaultNS: 'translation',
        resources: { [locale]: { translation: readCatalog(locale) } },
      });

      counts.forEach((count, index) => {
        expect(instance.t('post_to_channels', { count })).toBe(expected[index]);
      });
    },
  );
});
