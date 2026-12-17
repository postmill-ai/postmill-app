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

const locales = fs.readdirSync(localeRoot);
const english = readCatalog('en');

const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

describe('uploader save-failure translation', () => {
  it('keeps the save-failure placeholders in every locale', () => {
    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of ['upload_save_failed', 'upload_save_partial']) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(
          placeholders(catalog[key]),
          `${locale} ${key} placeholders`,
        ).toEqual(placeholders(english[key]));
      }
    }
  });

  const assertLocalized = (key: string) => {
    expect(english[key]).toBeTruthy();

    for (const locale of locales) {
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
    assertLocalized('upload_save_unconfirmed');
    assertLocalized('upload_save_partial_unconfirmed');
    assertLocalized('upload_save_partial_refused');
    assertLocalized('upload_complete_failed');
  });

  it('keeps the partial-save placeholders in every locale', () => {
    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of [
        'upload_save_partial',
        'upload_save_partial_unconfirmed',
        'upload_save_partial_refused',
      ]) {
        for (const placeholder of ['{{saved}}', '{{total}}']) {
          expect(catalog[key], `${locale} ${key} ${placeholder}`).toContain(
            placeholder,
          );
        }
      }
      for (const placeholder of ['{{saved}}', '{{total}}', '{{files}}']) {
        expect(
          catalog.upload_save_partial,
          `${locale} upload_save_partial ${placeholder}`,
        ).toContain(placeholder);
        expect(
          catalog.upload_save_partial_unconfirmed,
          `${locale} upload_save_partial_unconfirmed ${placeholder}`,
        ).toContain(placeholder);
      }
      for (const placeholder of ['{{refusal}}', '{{files}}']) {
        expect(
          catalog.upload_save_partial_refused,
          `${locale} upload_save_partial_refused ${placeholder}`,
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

describe('post-unmount upload notice translations', () => {
  it('localizes both notice variants with a files placeholder in every catalog', () => {
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of [
        'upload_finished_after_composer_closed',
        'upload_finished_after_view_closed',
      ]) {
        const value = catalog[key];
        expect(value, `${locale} ${key}`).toBeTruthy();
        expect(value, `${locale} names the saved files`).toContain('{{files}}');
        if (locale !== 'en') {
          expect(value, `${locale} ${key} is translated`).not.toBe(
            english[key],
          );
        }
      }
      expect(
        catalog.open_in_files,
        `${locale} open_in_files`,
      ).toBeTruthy();
    }
  });

  it('names Files in the English notices', () => {
    expect(english.upload_finished_after_composer_closed).toMatch(/Files/);
    expect(english.upload_finished_after_view_closed).toMatch(/Files/);
    expect(english.open_in_files).toBe('Open in Files');
  });
});
