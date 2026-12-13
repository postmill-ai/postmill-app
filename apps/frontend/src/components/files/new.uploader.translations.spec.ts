import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';
import en from '@postmill-ai/react/translation/locales/en/translation.json';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;

const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

const unconfirmedKeys = [
  'upload_save_unconfirmed',
  'upload_save_unconfirmed_all',
  'upload_save_unconfirmed_partial',
];
const english = readCatalog('en');

describe('uploader save-failure translation', () => {
  const assertLocalized = (key: string) => {
    const english = readCatalog('en');
    expect(english[key]).toBeTruthy();

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      if (locale !== 'en') {
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
          english[key],
        );
      }
    }
  };

  it('resolves the save-failure keys in every UI locale', () => {
    assertLocalized('upload_save_failed');
    assertLocalized('upload_save_partial');
  });

  it('keeps the partial-save placeholders in every locale', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const placeholder of ['{{saved}}', '{{total}}', '{{files}}']) {
        expect(
          catalog.upload_save_partial,
          `${locale} upload_save_partial ${placeholder}`,
        ).toContain(placeholder);
      }
    }
  });

  it('renders file names literally through the real English catalog', async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'en',
      fallbackLng: 'en',
      defaultNS: 'translation',
      resources: { en: { translation: en } },
    });

    const message = instance.t('upload_save_partial', {
      saved: 1,
      total: 3,
      files: "John's photo.png, R&D.png",
      interpolation: { escapeValue: false },
    });

    // i18next escapes interpolated values by default; the toaster renders the
    // string as text, so names must arrive with their literal characters.
    expect(message).toBe(
      "Saved 1 of 3 files. Could not save: John's photo.png, R&D.png",
    );
    expect(message).not.toContain('&#39;');
    expect(message).not.toContain('&amp;');
  });
});

describe('save-media unconfirmed notices', () => {
  it('has every notice translated in every locale with matching placeholders', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of unconfirmedKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(
          placeholders(catalog[key]),
          `${locale} ${key} placeholders`,
        ).toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key],
          );
        }
      }
    }
  });
});
