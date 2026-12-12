import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;
const placeholders = (value: string) => [...value.matchAll(/{{([^}]+)}}/g)]
  .map((match) => match[1])
  .sort();

// Layer toolbar and row strings introduced by KAN-23 (PR #633 review).
const keys = [
  'designer_adjust_hint',
  'designer_adjust_short',
  'designer_clip_hint',
  'designer_clip_short',
  'designer_delete_layers_hint',
  'designer_delete_named_layer',
  'designer_effects_hint',
  'designer_effects_short',
  'designer_group_hint',
  'designer_group_short',
  'designer_layer_actions',
  'designer_layers_frozen_hint',
  'designer_layers_image_only_hint',
  'designer_layers_locked_group_hint',
  'designer_layers_locked_selection_hint',
  'designer_layers_select_hint',
  'designer_link_hint',
  'designer_link_short',
  'designer_locked_by_group',
  'designer_locked_by_group_short',
  'designer_locked_layer_hint',
  'designer_mask_hint',
  'designer_mask_short',
  'designer_named_layer_mask',
  'designer_new_layer_hint',
  'designer_new_layer_short',
  'designer_unlink_hint',
  'layer_opacity',
  'locked',
];
const interpolated = [
  'designer_delete_named_layer',
  'designer_named_layer_mask',
];
// Count-bearing string, so it needs the plural categories of each language.
const pluralForms: Record<string, string[]> = {
  ar: ['zero', 'one', 'two', 'few', 'many', 'other'],
  pl: ['one', 'few', 'many', 'other'],
  ru: ['one', 'few', 'many', 'other'],
};
const defaultPluralForms = ['one', 'other'];
const pluralKeys = (locale: string) =>
  (pluralForms[locale] || defaultPluralForms).map((form) => `designer_group_items_${form}`);
// Values that legitimately match English in these locales (loanwords or
// cognates that the locale's own designer terminology already uses).
const identicalOK: Record<string, string[]> = {
  designer_clip_short: ['de', 'fr', 'vi', 'id', 'nl'],
  designer_group_items_one: ['id', 'nl', 'pt'],
  designer_group_items_other: ['nl'],
};
const english = readCatalog('en');

describe('layers translation catalogs', () => {
  it('provides the toolbar and row strings in every locale', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }
      for (const key of interpolated) {
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
      }
      if (locale !== 'en') {
        for (const key of keys) {
          if (identicalOK[key]?.includes(locale)) continue;
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });

  it('uses one plural key family instead of a count-of-one override', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      expect(catalog.designer_group_item, `${locale} obsolete singular`).toBeUndefined();
      expect(catalog.designer_group_items, `${locale} obsolete flat plural`).toBeUndefined();
      for (const key of pluralKeys(locale)) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`).toEqual(['count']);
        if (locale !== 'en' && !identicalOK[key]?.includes(locale)) {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});
