import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import i18next from 'i18next';
import en from '@postmill-ai/react/translation/locales/en/translation.json';

const localeRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../libraries/react-shared-libraries/src/translation/locales'
);

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

describe('uploader save-failure translation', () => {
  const assertLocalized = (key: string) => {
    const english = readCatalog('en');
    expect(english[key]).toBeTruthy();

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      if (locale !== 'en') {
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
          english[key]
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
          `${locale} upload_save_partial ${placeholder}`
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
      "Saved 1 of 3 files. Could not save: John's photo.png, R&D.png"
    );
    expect(message).not.toContain('&#39;');
    expect(message).not.toContain('&amp;');
  });
});

describe('post-unmount upload notice translations', () => {
  const english = readCatalog('en');

  it('localizes the Files notice and reuses the existing Files action label', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      expect(
        catalog.upload_finished_after_composer_closed,
        `${locale} upload_finished_after_composer_closed`
      ).toBeTruthy();
      expect(catalog.open_in_files, `${locale} open_in_files`).toBeTruthy();
      if (locale !== 'en') {
        expect(
          catalog.upload_finished_after_composer_closed,
          `${locale} is translated`
        ).not.toBe(english.upload_finished_after_composer_closed);
      }
    }
  });

  it('names Files in the English notice', () => {
    expect(english.upload_finished_after_composer_closed).toMatch(/Files/);
    expect(english.open_in_files).toBe('Open in Files');
  });
});
