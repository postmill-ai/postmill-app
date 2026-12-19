import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;
const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

// Post-detail strings that were already rendered through t() on main without
// catalog entries (tracked in KAN-241) — the fallback English reached every
// non-English user. Placeholder keys must keep the {{...}} shape of English.
// post_id joins the list now that KAN-239 / PR #691 has landed its catalog
// entries.
const keys = [
  'approval',
  'approved',
  'pending_approval',
  'rejected',
  'campaign',
  'recurring',
  'release',
  'via',
  'post_id',
  'click_to_copy',
  'change_color',
  'more_channels',
  'impressions',
  'last_updated',
  'no_analytics_yet',
  'n_channels',
  'n_posts_in_thread',
  'repeats_every_n_days',
  'switch_to_channel',
  'creation_method_api',
  'creation_method_autopost',
  'creation_method_cli',
  'creation_method_mcp',
  'creation_method_web',
];
const english = readCatalog('en');

// 'via' and the creation_method_* labels are proper/loan tokens that stay
// identical to English in several locales, so they are presence-checked only.
const untranslatedTokens = [
  'via',
  ...keys.filter((key) => key.startsWith('creation_method_')),
];
const translatedKeys = keys.filter((key) => !untranslatedTokens.includes(key));

// Exact matches that are still correct translations.
const sameAsEnglishAllowed = ['fr:impressions'];

// Count strings that must expose i18next plural forms.
const pluralizedKeys = [
  'n_channels',
  'n_posts_in_thread',
  'repeats_every_n_days',
] as const;

// i18next v4 plural suffixes required per locale. The i18n guard enforces
// full key parity with `en`, so even single-form languages need `_one` and
// `_other`; they repeat the same value in both.
const pluralSuffixes: Record<string, string[]> = {
  en: ['_one', '_other'],
  es: ['_one', '_other'],
  fr: ['_one', '_other'],
  de: ['_one', '_other'],
  it: ['_one', '_other'],
  pt: ['_one', '_other'],
  nl: ['_one', '_other'],
  ru: ['_one', '_few', '_many', '_other'],
  pl: ['_one', '_few', '_many', '_other'],
  ar: ['_zero', '_one', '_two', '_few', '_many', '_other'],
  ja: ['_one', '_other'],
  zh: ['_one', '_other'],
  ko: ['_one', '_other'],
  vi: ['_one', '_other'],
  id: ['_one', '_other'],
  tr: ['_one', '_other'],
};

// Some natural singular/zero/dual forms omit the numeric placeholder.
const placeholderOmitted = new Set([
  'ar:n_channels_zero',
  'ar:n_channels_two',
  'ar:n_posts_in_thread_zero',
  'ar:n_posts_in_thread_two',
  'ar:repeats_every_n_days_zero',
  'ar:repeats_every_n_days_one',
  'ar:repeats_every_n_days_two',
  'de:repeats_every_n_days_one',
  'es:repeats_every_n_days_one',
  'fr:repeats_every_n_days_one',
  'it:repeats_every_n_days_one',
  'nl:repeats_every_n_days_one',
  'pl:repeats_every_n_days_one',
  'pt:repeats_every_n_days_one',
]);

describe('post-detail translation catalog gaps', () => {
  it('provides the previously missing strings in every locale', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);
    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(
          placeholders(catalog[key]),
          `${locale} ${key} placeholders`,
        ).toEqual(placeholders(english[key]));
      }
      if (locale !== 'en') {
        for (const key of translatedKeys) {
          if (sameAsEnglishAllowed.includes(`${locale}:${key}`)) continue;
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key],
          );
        }
      }
    }
  });

  it('provides plural forms for count strings in every locale', () => {
    const locales = fs.readdirSync(localeRoot);
    for (const locale of locales) {
      const catalog = readCatalog(locale);
      const suffixes = pluralSuffixes[locale] ?? [];
      for (const key of pluralizedKeys) {
        for (const suffix of suffixes) {
          const fullKey = `${key}${suffix}`;
          expect(catalog[fullKey], `${locale} ${fullKey}`).toBeTruthy();

          const expected = english[fullKey] ?? english[key];
          if (!placeholderOmitted.has(`${locale}:${fullKey}`)) {
            expect(
              placeholders(catalog[fullKey]),
              `${locale} ${fullKey} placeholders`,
            ).toEqual(placeholders(expected));
          }
        }
      }
    }
  });

  it('resolves plural count strings through i18next', async () => {
    const resolver = i18next.createInstance();
    await resolver.init({
      lng: 'en',
      fallbackLng: false,
      supportedLngs: fs.readdirSync(localeRoot),
      interpolation: { escapeValue: false },
      resources: Object.fromEntries(
        fs.readdirSync(localeRoot).map((locale) => [
          locale,
          { translation: readCatalog(locale) },
        ]),
      ),
    });

    const resolve = (lng: string, key: string, count: number) =>
      resolver.changeLanguage(lng).then(() => resolver.t(key, { count }));

    // English
    expect(await resolve('en', 'n_channels', 1)).toBe('1 channel');
    expect(await resolve('en', 'n_channels', 5)).toBe('5 channels');
    expect(await resolve('en', 'n_posts_in_thread', 1)).toBe(
      '1 post in this thread',
    );
    expect(await resolve('en', 'repeats_every_n_days', 1)).toBe(
      'Repeats every 1 day',
    );
    expect(await resolve('en', 'repeats_every_n_days', 5)).toBe(
      'Repeats every 5 days',
    );

    // Russian
    expect(await resolve('ru', 'n_channels', 2)).toBe('2 канала');
    expect(await resolve('ru', 'n_channels', 5)).toBe('5 каналов');
    expect(await resolve('ru', 'n_posts_in_thread', 2)).toBe(
      '2 поста в этой цепочке',
    );
    expect(await resolve('ru', 'n_posts_in_thread', 5)).toBe(
      '5 постов в этой цепочке',
    );
    expect(await resolve('ru', 'repeats_every_n_days', 2)).toBe(
      'Повторяется каждые 2 дня',
    );
    expect(await resolve('ru', 'repeats_every_n_days', 5)).toBe(
      'Повторяется каждые 5 дней',
    );
    expect(await resolve('ru', 'repeats_every_n_days', 1)).toBe(
      'Повторяется каждый 1 день',
    );
    // Russian uses the `one` form for 21, 31, 41… so it must keep the number.
    expect(await resolve('ru', 'repeats_every_n_days', 21)).toBe(
      'Повторяется каждый 21 день',
    );

    // Polish
    expect(await resolve('pl', 'n_channels', 2)).toBe('2 kanały');
    expect(await resolve('pl', 'n_channels', 5)).toBe('5 kanałów');
    expect(await resolve('pl', 'n_posts_in_thread', 2)).toBe(
      '2 posty w tym wątku',
    );
    expect(await resolve('pl', 'n_posts_in_thread', 5)).toBe(
      '5 postów w tym wątku',
    );
    expect(await resolve('pl', 'repeats_every_n_days', 2)).toBe(
      'Powtarza się co 2 dni',
    );
    expect(await resolve('pl', 'repeats_every_n_days', 5)).toBe(
      'Powtarza się co 5 dni',
    );

    // Arabic
    expect(await resolve('ar', 'n_channels', 0)).toBe('لا توجد قنوات');
    expect(await resolve('ar', 'n_channels', 1)).toBe('1 قناة');
    expect(await resolve('ar', 'n_channels', 2)).toBe('قناتان');
    expect(await resolve('ar', 'n_channels', 5)).toBe('5 قنوات');
    expect(await resolve('ar', 'n_channels', 11)).toBe('11 قناة');
    expect(await resolve('ar', 'n_posts_in_thread', 0)).toBe(
      'لا توجد منشورات في هذا الموضوع',
    );
    expect(await resolve('ar', 'n_posts_in_thread', 1)).toBe(
      '1 منشور في هذا الموضوع',
    );
    expect(await resolve('ar', 'n_posts_in_thread', 2)).toBe(
      'منشوران في هذا الموضوع',
    );
    expect(await resolve('ar', 'repeats_every_n_days', 0)).toBe('لا يتكرر');
    expect(await resolve('ar', 'repeats_every_n_days', 1)).toBe(
      'يتكرر كل يوم',
    );
    expect(await resolve('ar', 'repeats_every_n_days', 2)).toBe(
      'يتكرر كل يومين',
    );
    expect(await resolve('ar', 'repeats_every_n_days', 5)).toBe(
      'يتكرر كل 5 أيام',
    );
    expect(await resolve('ar', 'repeats_every_n_days', 11)).toBe(
      'يتكرر كل 11 يومًا',
    );

    // Singular interval forms read naturally without the numeral.
    expect(await resolve('es', 'repeats_every_n_days', 1)).toBe(
      'Se repite cada día',
    );
    expect(await resolve('fr', 'repeats_every_n_days', 1)).toBe(
      'Se répète tous les jours',
    );
    expect(await resolve('it', 'repeats_every_n_days', 1)).toBe(
      'Si ripete ogni giorno',
    );
    expect(await resolve('nl', 'repeats_every_n_days', 1)).toBe(
      'Herhaalt elke dag',
    );
    expect(await resolve('pl', 'repeats_every_n_days', 1)).toBe(
      'Powtarza się co dzień',
    );
    expect(await resolve('pt', 'repeats_every_n_days', 1)).toBe(
      'Repete todos os dias',
    );

    // Languages without a plural distinction repeat the same value in both
    // suffixes; i18next still resolves them rather than falling back to `en`.
    expect(await resolve('ja', 'n_channels', 1)).toBe('1 チャンネル');
    expect(await resolve('ja', 'n_channels', 5)).toBe('5 チャンネル');
    expect(await resolve('tr', 'n_channels', 1)).toBe('1 kanal');
    expect(await resolve('tr', 'n_channels', 5)).toBe('5 kanal');
  });
});
