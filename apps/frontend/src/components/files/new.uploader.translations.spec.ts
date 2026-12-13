import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createInstance } from 'i18next';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

const english = readCatalog('en');

describe('Transloadit save-media notices', () => {
  it('localizes both notices in every locale', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of ['upload_save_failed', 'upload_save_partial']) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`).toEqual(
          placeholders(english[key])
        );
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key]
          );
        }
      }
    }
  });

  it('requires escaping to be disabled to show a failed file name as typed', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'en',
      defaultNS: 'translation',
      resources: { en: { translation: english } },
    });
    const params = {
      saved: 1,
      total: 2,
      files: "John's & co.png",
    };

    // i18next escapes interpolated values by default, which would show the
    // name as `John&#39;s &amp; co.png` in the toast.
    expect(i18n.t('upload_save_partial', params)).toBe(
      'Saved 1 of 2 files. Could not save: John&#39;s &amp; co.png'
    );
    expect(
      i18n.t('upload_save_partial', {
        ...params,
        interpolation: { escapeValue: false },
      })
    ).toBe("Saved 1 of 2 files. Could not save: John's & co.png");
  });
});
