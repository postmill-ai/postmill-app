import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { actionLabelKey, type DesignerAction } from './actions';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;
const placeholders = (value: string) => [...value.matchAll(/{{([^}]+)}}/g)]
  .map((match) => match[1])
  .sort();

const action = { id: 'convert-mode', label: 'Edit as Video' } as DesignerAction;
const menuKey = actionLabelKey(action);
const oldMenuKey = 'designer_action_convert_mode_convert_to_video_mode';
const english = readCatalog('en');
const dialogKeys = Object.keys(english).filter((key) => key.startsWith('edit_as_video_'));
const locales = fs.readdirSync(localeRoot);

const TOOL_LABEL_KEYS = Object.keys(english).filter((key) => key.startsWith('tool_'));
const DESELECT_KEY = 'designer_action_select_deselect_deselect';
// Locale/key pairs whose correct translation is spelled identically to English
// (genuine cognates and established loanwords, e.g. German "Hand"/"Radius").
const TRANSLATION_TWIN_EXCEPTIONS = new Set([
  'de:tool_artboard', 'de:tool_hand', 'de:tool_lasso_free', 'de:tool_opt_radius',
  'de:tool_shape_ellipse', 'de:tool_shape_polygon',
  'fr:tool_lasso_free', 'fr:tool_opt_angle', 'fr:tool_opt_gradient_type', 'fr:tool_opt_mode',
  'fr:tool_opt_points', 'fr:tool_shape_ellipse', 'fr:tool_shape_rect', 'fr:tool_shape_triangle',
  'id:tool_lasso_free', 'id:tool_opt_mode', 'id:tool_opt_radius',
  'nl:tool_artboard', 'nl:tool_hand', 'nl:tool_lasso_free', 'nl:tool_opt_gradient_type',
  'nl:tool_opt_radius', 'nl:tool_pen',
  'pl:tool_gradient', 'pl:tool_lasso_free',
  'vi:tool_artboard', 'vi:tool_lasso_free',
]);

describe('Edit as Video translation catalogs', () => {
  it('uses the generated menu key and localized dialog strings in every locale', () => {
    expect(menuKey).toBe('designer_action_convert_mode_edit_as_video');
    expect(dialogKeys).toHaveLength(16);

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      expect(catalog[menuKey], `${locale} menu label`).toBeTruthy();
      expect(catalog[oldMenuKey], `${locale} obsolete key`).toBeUndefined();
      for (const key of dialogKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
      if (locale !== 'en') {
        expect(catalog[menuKey], `${locale} menu label is translated`).not.toBe(english[menuKey]);
      }
    }
  });
});

describe('Designer tool label catalogs', () => {
  it('carries every tool-rail / tool-options label, translated, in every locale', () => {
    expect(TOOL_LABEL_KEYS.length).toBe(68);
    expect(english[DESELECT_KEY]).toBe('Deselect');

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of TOOL_LABEL_KEYS) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en' && !TRANSLATION_TWIN_EXCEPTIONS.has(`${locale}:${key}`)) {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
      expect(catalog[DESELECT_KEY], `${locale} ${DESELECT_KEY}`).toBeTruthy();
      if (locale !== 'en') {
        expect(catalog[DESELECT_KEY], `${locale} ${DESELECT_KEY} is translated`).not.toBe(english[DESELECT_KEY]);
      }
    }
  });
});
