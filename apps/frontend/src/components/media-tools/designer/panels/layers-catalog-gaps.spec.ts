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

// Strings the Designer Layers panel, template folder tree, and floating
// panel already rendered through t() on main without catalog entries, so
// non-English users always saw the English fallback (KAN-256 layers slice).
const keys = [
  'clipped',
  'expand',
  'collapse',
  'hide_layer',
  'show_layer',
  'unlock_layer',
  'lock_layer',
  'layer_effects',
  'linked',
  'layers_panel_empty',
  'designer_mask_disabled',
  'designer_paint_mask',
  'designer_move_panel',
  'designer_resize_panel',
];
const interpolated = ['designer_move_panel', 'designer_resize_panel'];
const english = readCatalog('en');

describe('layers translation catalog gaps', () => {
  it('provides the previously missing strings in every locale', () => {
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
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});
