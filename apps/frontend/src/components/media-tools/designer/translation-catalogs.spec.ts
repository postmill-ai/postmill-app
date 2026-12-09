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

const stickerKeys = [
  'brand_kit_section_stickers',
  'brand_sticker',
  'brand_sticker_caption',
  'brand_stickers',
  'brand_stickers_empty',
  'brand_stickers_hint',
  'designer_add_sticker_to_canvas',
  'designer_add_to_design',
  'designer_couldnt_load_stickers',
  'designer_preparing_preview',
  'designer_save_as_sticker',
  'designer_sticker',
  'designer_sticker_choose_brand',
  'designer_sticker_dimensions_failed',
  'designer_sticker_follow_cutout',
  'designer_sticker_outline_color',
  'designer_sticker_preview_unavailable',
  'designer_sticker_read_only_brand',
  'designer_sticker_save_failed',
  'designer_sticker_saved',
  'designer_sticker_shadow',
  'designer_sticker_shape',
  'designer_sticker_thickness',
  'designer_stickers',
  'designer_stickers_choose_brand',
  'designer_stickers_empty',
  'designer_turn_into_sticker',
];
const updatedStickerKeys = ['designer_brand_empty_state'];


const uploadKeys = [
  'add_more',
  'add_more_files',
  'browse_files',
  'cancel_upload',
  'could_not_upload_file',
  'drop_files_browse',
  'drop_files_here',
  'error',
  'file_upload_limit_exceeded_detailed',
  'only_video_formats_supported',
  'processing_video',
  'remove_file',
  'retry_upload',
  'unnamed_file',
  'upload_complete',
  'upload_media',
  'uploaded_file_success',
  'upload_category_image',
  'upload_category_video',
  'upload_category_audio',
  'upload_category_document',
] as const;

const uppyPlaceholders = (value: string) => [...value.matchAll(/%\{([^}]+)\}/g)]
  .map((match) => match[1])
  .sort();

describe('Media picker upload translation catalogs', () => {
  it('contains every uploader string with matching placeholders in all 16 locales', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of uploadKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        expect(uppyPlaceholders(catalog[key]), `${locale} ${key} Uppy placeholders`)
          .toEqual(uppyPlaceholders(english[key]));
      }
    }
  });
});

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

const formatScopeKeys = [
  'designer_needs_a_check_hint',
  'designer_format_text_issues',
  'designer_format_missing_elements',
  'designer_add_missing_elements',
  'designer_missing_elements_restored',
  'designer_no_missing_elements',
  'designer_element_editing_scope',
  'designer_this_format_only',
  'designer_all_formats',
  'designer_all_formats_hint',
  'designer_element_added_this_format',
  'designer_element_removed_this_format',
  'designer_element_added_linked_formats',
  'designer_element_removed_linked_formats',
  'designer_frozen_formats_skipped',
  'designer_preflight_text_overflow',
  'designer_preflight_missing_linked_elements',
];

describe('Designer format-scope translation catalogs', () => {
  it('has every key localized outside English with matching placeholders', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of formatScopeKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});

const safeZoneKeys = ['designer_format_profile_photo_safe_zone'];

describe('Designer safe-zone translation catalogs', () => {
  it('localizes the profile-photo warning outside English with matching placeholders', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of safeZoneKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});

const pluralKeys = [
  'designer_format_text_issues',
  'designer_format_missing_elements',
  'designer_missing_elements_restored',
  'designer_frozen_formats_skipped',
  'designer_preflight_missing_linked_elements',
  'designer_element_added_linked_formats',
  'designer_element_removed_linked_formats',
];
const basePluralSuffixes = ['one', 'other'];
const extraPluralSuffixes: Record<string, string[]> = {
  ar: ['zero', 'two', 'few', 'many'],
  pl: ['few', 'many'],
  ru: ['few', 'many'],
};

describe('Designer format-scope plural catalogs', () => {
  it('has plural forms for every counted string, with placeholders and translations', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of pluralKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        for (const suffix of [...basePluralSuffixes, ...(extraPluralSuffixes[locale] ?? [])]) {
          const formKey = `${key}_${suffix}`;
          expect(catalog[formKey], `${locale} ${formKey}`).toBeTruthy();
          expect(placeholders(catalog[formKey]), `${locale} ${formKey} placeholders`)
            .toEqual(placeholders(english[key]));
          expect(catalog[formKey], `${locale} ${formKey} keeps the count`)
            .toContain('{{count}}');
          if (locale !== 'en') {
            expect(catalog[formKey], `${locale} ${formKey} is translated`)
              .not.toBe(english[formKey] ?? english[key]);
          }
        }
      }
    }
  });
});


describe('Sticker translation catalogs', () => {
  it('has every new sticker key in every locale with matching placeholders and translations', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of stickerKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
      for (const key of updatedStickerKeys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});
