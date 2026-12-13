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

// Tool-rail / tool-options labels only. Excluded:
// - tool_crop (added by #619, covered by REVIEW_KEYS)
// - tool_pending_hint (has its own suite below)
// - tool_hint_* and tool_opt_*_hint (hint copy added by #645, covered elsewhere)
const TOOL_LABEL_KEYS = Object.keys(english).filter(
  (key) =>
    key.startsWith('tool_') &&
    key !== 'tool_crop' &&
    key !== 'tool_pending_hint' &&
    !key.startsWith('tool_hint_') &&
    key !== 'tool_opt_gradient_hint' &&
    key !== 'tool_opt_gradient_target_hint' &&
    // Agent chat's tool-call label, not a Designer tool.
    key !== 'tool_call',
);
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
const REVIEW_KEYS = [
  'designer_action_select_all_layers_select_all_layers',
  'designer_action_select_deselect_layers_deselect_layers',
  'designer_ai_detect_subject_desc',
  'designer_deselect_layers',
  'designer_deselect_pixels',
  'designer_select_all_pixels',
  'tool_crop',
];
const OBSOLETE_REVIEW_KEYS = ['designer_action_deselect_deselect', 'designer_select_all_lower'];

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

describe('Designer title and status translation catalogs', () => {
  const keys = [
    'designer_applying_filters',
    'designer_click_to_rename',
    'designer_folders_failed',
    'designer_move_failed',
    'designer_move_to_folder',
    'designer_moved_to_folder',
    'designer_save_failed_paused',
    'designer_save_failed_retrying',
    'designer_save_status',
    'designer_saved_just_now',
    'designer_saved_relative',
    'just_now',
    'unsaved_changes',
  ];

  it('has localized values and matching placeholders in every locale', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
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

const missingKeys = ['caption_optional', 'designer_bg_result_outdated'];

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

describe('Designer review label catalogs (KAN-21 follow-up)', () => {
  it('carries the new shortcut/action/tool labels in every locale and drops the orphaned keys', () => {
    expect(REVIEW_KEYS.length).toBe(7);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of REVIEW_KEYS) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
      for (const key of OBSOLETE_REVIEW_KEYS) {
        expect(catalog[key], `${locale} obsolete ${key}`).toBeUndefined();
      }
    }
  });
});

describe('pending-tool hint translation catalogs', () => {
  it('ships tool_pending_hint in every locale with matching placeholders', () => {
    expect(english.tool_pending_hint).toBeTruthy();
    expect(placeholders(english.tool_pending_hint)).toEqual(['tool']);

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      expect(catalog.tool_pending_hint, `${locale} tool_pending_hint`).toBeTruthy();
      expect(placeholders(catalog.tool_pending_hint!), `${locale} tool_pending_hint placeholders`)
        .toEqual(placeholders(english.tool_pending_hint!));
      if (locale !== 'en') {
        expect(catalog.tool_pending_hint, `${locale} tool_pending_hint is translated`)
          .not.toBe(english.tool_pending_hint);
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

describe('Background removal translation catalogs', () => {
  it('has designer_bg_result_sizing in every locale with a translation', () => {
    const key = 'designer_bg_result_sizing';

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
        .toEqual(placeholders(english[key]));
      if (locale !== 'en') {
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
      }
    }
  });
});

describe('Sticker translation catalogs', () => {
  it('mentions stickers in the brand empty state', () => {
    expect(english.designer_brand_empty_state).toMatch(/sticker/i);
  });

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

describe('Missing i18n keys translation catalogs', () => {
  it('has caption_optional and designer_bg_result_outdated in every locale with matching placeholders and translations', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of missingKeys) {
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

// KAN-256 residual slice: arrow-head, dash-preset, per-corner radius and
// timeline shortcut labels are held in data tables and rendered through
// `t(entry.labelKey, entry.label)`, so the literal t()/labelKey sweep in the
// ticket list is the only place they showed up. They were absent from all 16
// catalogs, so every locale rendered the English fallback verbatim.
const LABEL_TABLE_KEYS = [
  'designer_arrow_none',
  'designer_arrow_arrow',
  'designer_arrow_triangle',
  'designer_arrow_circle',
  'designer_arrow_square',
  'designer_arrow_bar',
  'designer_dash_solid',
  'designer_dash_dashed',
  'designer_dash_dotted',
  'designer_corner_top_left',
  'designer_corner_top_right',
  'designer_corner_bottom_right',
  'designer_corner_bottom_left',
  'designer_color_50_gray',
  'designer_clone_stamp_set_source',
  'designer_video_play_pause',
  'designer_video_remove_clip',
  'designer_video_ruler_step',
  'designer_video_frame_step',
  'designer_video_scrub',
];
// "Triangle" is the correct French term for the arrow-head shape, so the
// translation legitimately matches English there.
const LABEL_TABLE_TRANSLATION_TWINS = new Set(['fr:designer_arrow_triangle']);
// The solid dash preset is a stroke style, not a fill type. In these locales
// the fill label is a colour term (de "Einfarbig" = monochrome, it "Tinta
// unita" = solid colour, …), so reusing it would mislabel the stroke control
// next to the dashed/dotted options. Spanish, Portuguese, Russian and Turkish
// legitimately use the same word for a solid fill and a solid line.
const SOLID_DASH_MUST_NOT_REUSE_FILL_LABEL = [
  'ar',
  'de',
  'fr',
  'it',
  'ja',
  'ko',
  'nl',
  'pl',
  'vi',
  'zh',
];

describe('Designer label-table translation catalogs (KAN-256)', () => {
  it('uses a stroke-style term for the solid dash preset, not the fill colour label', () => {
    for (const locale of SOLID_DASH_MUST_NOT_REUSE_FILL_LABEL) {
      const catalog = readCatalog(locale);
      expect(catalog.designer_dash_solid, `${locale} solid dash preset`)
        .not.toBe(catalog.designer_fill_solid);
    }
  });

  it('carries the shape and shortcut labels, translated, in every locale', () => {
    expect(LABEL_TABLE_KEYS).toHaveLength(20);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of LABEL_TABLE_KEYS) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en' && !LABEL_TABLE_TRANSLATION_TWINS.has(`${locale}:${key}`)) {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});
