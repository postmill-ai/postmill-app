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

// Some singular/zero/dual forms naturally omit the numeric placeholder.
const placeholderOmitted = new Set([
  'es:last_n_days_one',
  'fr:last_n_days_one',
  'de:last_n_days_one',
  'it:last_n_days_one',
  'pt:last_n_days_one',
  'nl:last_n_days_one',
  'ar:last_n_days_zero',
  'ar:last_n_days_one',
  'ar:last_n_days_two',
]);

describe('last_n_days plural forms', () => {
  it('has the required plural suffixes in every locale', () => {
    const english = readCatalog('en');
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      expect(catalog.last_n_days, `${locale} base key`).toBeTruthy();

      for (const suffix of pluralSuffixes[locale] ?? []) {
        const fullKey = `last_n_days${suffix}`;
        expect(catalog[fullKey], `${locale} ${fullKey}`).toBeTruthy();

        const expected = english[fullKey] ?? english.last_n_days;
        if (!placeholderOmitted.has(`${locale}:${fullKey}`)) {
          expect(
            placeholders(catalog[fullKey]),
            `${locale} ${fullKey} placeholders`,
          ).toEqual(placeholders(expected));
        }
      }
    }
  });

  it('resolves last_n_days through i18next for sample counts', async () => {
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

    const resolve = (lng: string, count: number) =>
      resolver.changeLanguage(lng).then(() =>
        resolver.t('last_n_days', { count }),
      );

    expect(await resolve('en', 1)).toBe('Last 1 day');
    expect(await resolve('en', 7)).toBe('Last 7 days');

    expect(await resolve('ru', 1)).toBe('Последний 1 день');
    expect(await resolve('ru', 2)).toBe('Последние 2 дня');
    expect(await resolve('ru', 5)).toBe('Последние 5 дней');
    // Russian uses the `one` category for 21, 31… so the numeral must stay.
    expect(await resolve('ru', 21)).toBe('Последний 21 день');
    expect(await resolve('ru', 31)).toBe('Последний 31 день');

    expect(await resolve('pl', 1)).toBe('Ostatni dzień: 1');
    expect(await resolve('pl', 2)).toBe('Ostatnie dni: 2');
    expect(await resolve('pl', 5)).toBe('Ostatnich dni: 5');

    expect(await resolve('ar', 0)).toBe('لا توجد أيام');
    expect(await resolve('ar', 1)).toBe('آخر يوم');
    expect(await resolve('ar', 2)).toBe('آخر يومين');
    expect(await resolve('ar', 5)).toBe('آخر 5 أيام');
    expect(await resolve('ar', 11)).toBe('آخر 11 يومًا');

    // Single-form languages resolve the same form for all counts.
    expect(await resolve('ja', 1)).toBe('過去1日間');
    expect(await resolve('ja', 7)).toBe('過去7日間');
    expect(await resolve('tr', 1)).toBe('Son 1 gün');
    expect(await resolve('tr', 7)).toBe('Son 7 gün');
    expect(await resolve('id', 1)).toBe('1 hari terakhir');
    expect(await resolve('id', 7)).toBe('7 hari terakhir');
  });
});
