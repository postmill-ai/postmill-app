import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;

const expectedEnglish = {
  content_packs_permission_title: 'Permission required',
  content_packs_permission_body: 'You do not have permission to manage content packs. Ask an organization admin to configure this, or skip this step.',
  add_color: 'Add color',
  no_colors_yet: 'No colors yet',
  replace: 'Replace',
  saving: 'Saving...',
  brand_create_failed: 'Failed to create brand',
  brand_name_required: 'Name is required',
};

describe('shared setup and brand translation catalogs', () => {
  it('contains localized values for every referenced key in all 16 locales', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const [key, englishValue] of Object.entries(expectedEnglish)) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale === 'en') {
          expect(catalog[key], `${locale} ${key}`).toBe(englishValue);
        } else {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(englishValue);
        }
      }
    }
  });
});
