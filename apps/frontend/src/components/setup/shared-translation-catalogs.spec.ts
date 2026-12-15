import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalogText = (locale: string) =>
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8');
const readCatalog = (locale: string) => JSON.parse(
  readCatalogText(locale),
) as Record<string, string>;

const expectedEnglish = {
  content_packs_permission_title: 'Permission required',
  content_packs_permission_body: 'You do not have permission to manage content packs. Ask an organization admin to configure this, or skip this step.',
  add_color: 'Add color',
  no_colors_yet: 'No colors yet',
  brand_color_roles_hint: 'Optionally tell AI Designer how to use each color. Colors can share a role as ordered choices; unassigned colors stay in the palette.',
  brand_color_role_for: 'Color role for {{color}}',
  color_palette: 'Your brand colors',
  brand_enforcement_description_v2: "When on, you'll get a gentle heads-up before saving a design that uses colors or fonts outside your brand.",
  replace: 'Replace',
  saving: 'Saving...',
  brand_create_failed: 'Failed to create brand',
  brand_name_missing: 'Name is required',
  setup_import_owner_only: 'Only an organization owner or admin can import an organization. Ask an owner or admin to complete this step.',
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

  // JSON.parse keeps the last duplicate key, so a merge that re-adds one of these
  // keys to a catalog would still render, just with the wrong value. Scan the raw
  // text instead so a duplicate added by an overlapping PR fails here.
  it('has no duplicate top-level keys in any locale catalog', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const seen = new Set<string>();
      const duplicates = new Set<string>();
      for (const match of readCatalogText(locale).matchAll(/^ {2}"([^"]+)"\s*:/gm)) {
        if (seen.has(match[1])) duplicates.add(match[1]);
        seen.add(match[1]);
      }
      expect([...duplicates], `${locale} duplicate keys`).toEqual([]);
    }
  });
});
