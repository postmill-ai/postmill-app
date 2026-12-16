import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { renderHook } from '@testing-library/react';
import {
  actionLabelKey,
  useDesignerActions,
  type DesignerAction,
  type DesignerActionCtx,
} from './actions';
import { createDesignerStore } from './designer.store';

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

const missingKeys = [
  'caption_optional',
  'designer_bg_result_outdated',
  'voiceover_saved_to_files_design_switched',
];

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

const ACTION_LABEL_KEYS = [
  'designer_action_clip_filter_blur_blur',
  'designer_action_clip_filter_brightness_brightness',
  'designer_action_clip_filter_contrast_contrast',
  'designer_action_clip_filter_grayscale_grayscale',
  'designer_action_clip_filter_saturate_saturate',
  'designer_action_clip_filter_sepia_sepia',
  'designer_action_distribute_h_centers_horizontal_centers',
  'designer_action_distribute_h_gaps_horizontal_spacing',
  'designer_action_distribute_v_centers_vertical_centers',
  'designer_action_distribute_v_gaps_vertical_spacing',
  'designer_action_export_postmill_export_pdesign',
  'designer_action_export_postmill_exporting_pdesign',
  'designer_action_fill_fill',
  'designer_action_filter_add_noise_add_noise',
  'designer_action_filter_blur_blur',
  'designer_action_filter_blur_more_blur_more',
  'designer_action_filter_box_blur_box_blur',
  'designer_action_filter_color_halftone_color_halftone',
  'designer_action_filter_crystallize_crystallize',
  'designer_action_filter_de_interlace_de_interlace',
  'designer_action_filter_despeckle_despeckle',
  'designer_action_filter_diffuse_diffuse',
  'designer_action_filter_displace_displace',
  'designer_action_filter_dust_and_scratches_dust_scratches',
  'designer_action_filter_emboss_emboss',
  'designer_action_filter_extrude_extrude',
  'designer_action_filter_facet_facet',
  'designer_action_filter_find_edges_find_edges',
  'designer_action_filter_flatten_flatten_filters',
  'designer_action_filter_fragment_fragment',
  'designer_action_filter_gaussian_blur_gaussian_blur',
  'designer_action_filter_last_last_filter',
  'designer_action_filter_lens_blur_lens_blur',
  'designer_action_filter_median_median',
  'designer_action_filter_mezzotint_mezzotint',
  'designer_action_filter_mosaic_mosaic',
  'designer_action_filter_motion_blur_motion_blur',
  'designer_action_filter_ntsc_colors_ntsc_colors',
  'designer_action_filter_oil_paint_oil_paint',
  'designer_action_filter_pinch_pinch',
  'designer_action_filter_pointillize_pointillize',
  'designer_action_filter_polar_coordinates_polar_coordinates',
  'designer_action_filter_radial_blur_radial_blur',
  'designer_action_filter_reduce_noise_reduce_noise',
  'designer_action_filter_ripple_ripple',
  'designer_action_filter_select_layer_hint_select_a_layer_to_apply_filters',
  'designer_action_filter_shape_blur_shape_blur',
  'designer_action_filter_sharpen_edges_sharpen_edges',
  'designer_action_filter_sharpen_more_sharpen_more',
  'designer_action_filter_sharpen_sharpen',
  'designer_action_filter_shear_shear',
  'designer_action_filter_smart_blur_smart_blur',
  'designer_action_filter_smart_sharpen_smart_sharpen',
  'designer_action_filter_solarize_solarize',
  'designer_action_filter_spherize_spherize',
  'designer_action_filter_surface_blur_surface_blur',
  'designer_action_filter_tiles_tiles',
  'designer_action_filter_trace_contour_trace_contour',
  'designer_action_filter_twirl_twirl',
  'designer_action_filter_unsharp_mask_unsharp_mask',
  'designer_action_filter_wave_wave',
  'designer_action_filter_wind_wind',
  'designer_action_filter_zigzag_zigzag',
  'designer_action_gen_audio_music_music',
  'designer_action_gen_audio_voiceover_voiceover',
  'designer_action_gen_video_generate_video',
  'designer_action_group_group_clips',
  'designer_action_group_group_layers',
  'designer_action_help_docs_designer_documentation',
  'designer_action_import_design_import_design_file',
  'designer_action_insert_audio_audio',
  'designer_action_insert_ellipse_ellipse',
  'designer_action_insert_line_line',
  'designer_action_insert_polygon_polygon',
  'designer_action_insert_shape_rectangle',
  'designer_action_insert_star_star',
  'designer_action_insert_sticker_sticker',
  'designer_action_insert_stock_icon_stock_icon',
  'designer_action_insert_triangle_triangle',
  'designer_action_insert_vector_vector',
  'designer_action_insert_video_video',
  'designer_action_layer_adj_black_white_black_white',
  'designer_action_layer_adj_brightness_contrast_brightness_contrast',
  'designer_action_layer_adj_channel_mixer_channel_mixer',
  'designer_action_layer_adj_clarity_dehaze_clarity_and_dehaze',
  'designer_action_layer_adj_color_balance_color_balance',
  'designer_action_layer_adj_curves_curves',
  'designer_action_layer_adj_exposure_exposure',
  'designer_action_layer_adj_gradient_map_gradient_map',
  'designer_action_layer_adj_hue_saturation_hue_saturation',
  'designer_action_layer_adj_invert_invert',
  'designer_action_layer_adj_levels_levels',
  'designer_action_layer_adj_photo_filter_photo_filter',
  'designer_action_layer_adj_posterize_posterize',
  'designer_action_layer_adj_selective_color_selective_color',
  'designer_action_layer_adj_threshold_threshold',
  'designer_action_layer_adj_vibrance_color_and_vibrance',
  'designer_action_layer_clip_create_clipping_mask',
  'designer_action_layer_fill_gradient_gradient',
  'designer_action_layer_fill_pattern_pattern',
  'designer_action_layer_fill_solid_solid_color',
  'designer_action_layer_hide_hide_layers',
  'designer_action_layer_hide_show_layers',
  'designer_action_layer_new_artboard_artboard',
  'designer_action_layer_new_artboard_group_artboard_from_group',
  'designer_action_layer_new_background_background_from_layer',
  'designer_action_layer_new_group_from_group_from_layers',
  'designer_action_layer_new_layer_layer',
  'designer_action_layer_new_track_audio_audio_track',
  'designer_action_layer_new_track_caption_caption_track',
  'designer_action_layer_new_track_image_image_track',
  'designer_action_layer_new_track_sticker_sticker_track',
  'designer_action_layer_new_track_text_text_track',
  'designer_action_layer_new_track_video_video_track',
  'designer_action_layer_offset_path_offset_path',
  'designer_action_layer_rename_rename_layer',
  'designer_action_layer_round_corners_round_corners',
  'designer_action_layer_style_bevel_emboss_bevel_and_emboss',
  'designer_action_layer_style_blending_blending_options',
  'designer_action_layer_style_clear_clear_layer_style',
  'designer_action_layer_style_color_overlay_color_overlay',
  'designer_action_layer_style_copy_copy_layer_style',
  'designer_action_layer_style_drop_shadow_drop_shadow',
  'designer_action_layer_style_extrusion_3d_extrusion',
  'designer_action_layer_style_global_light_global_light',
  'designer_action_layer_style_gradient_overlay_gradient_overlay',
  'designer_action_layer_style_inner_glow_inner_glow',
  'designer_action_layer_style_inner_shadow_inner_shadow',
  'designer_action_layer_style_noise_noise',
  'designer_action_layer_style_outer_glow_outer_glow',
  'designer_action_layer_style_paste_paste_layer_style',
  'designer_action_layer_style_pattern_overlay_pattern_overlay',
  'designer_action_layer_style_satin_satin',
  'designer_action_layer_style_stroke_stroke',
  'designer_action_layer_style_toggle_toggle_layer_style',
  'designer_action_lock_toggle_lock_layers',
  'designer_action_lock_toggle_unlock_layers',
  'designer_action_pathfinder_divide_divide',
  'designer_action_pathfinder_exclude_exclude',
  'designer_action_pathfinder_intersect_intersect',
  'designer_action_pathfinder_outline_outline',
  'designer_action_pathfinder_subtract_minus_front',
  'designer_action_pathfinder_unite_unite',
  'designer_action_record_voiceover_record_voiceover',
  'designer_action_select_all_pixels_all',
  'designer_action_select_inverse_inverse',
  'designer_action_select_reselect_reselect',
  'designer_action_slot_clear_clear_template_slot',
  'designer_action_slot_color_mark_as_color_slot',
  'designer_action_slot_image_mark_as_image_slot',
  'designer_action_slot_text_mark_as_text_slot',
  'designer_action_stroke_stroke',
  'designer_action_symbol_create_create_symbol',
  'designer_action_symbol_detach_detach_from_symbol',
  'designer_action_symbol_edit_edit_symbol_definition',
  'designer_action_text_to_outlines_convert_text_to_outlines',
  'designer_action_ungroup_ungroup_clips',
  'designer_action_ungroup_ungroup_layers',
  'designer_action_view_clear_guides_clear_guides',
  'designer_action_view_grid_grid',
  'designer_action_view_pages_pages_carousel',
  'designer_action_view_snap_grid_snap_to_grid',
  'designer_action_view_touchpad_mode_touchpad_mode',
  'designer_action_win_history_history',
  'designer_action_win_template_template_fields',
];

/**
 * KAN-1910: menu-bar.tsx and command-palette.tsx translate every command through
 * t(actionLabelKey(action), label). The generated keys are invisible to a literal
 * t() sweep, so this block locks them across all catalogs and fails when a new
 * command ships without its translations.
 */
/** Genuine cognates / established loanwords that are spelled as in English. */
const ACTION_LABEL_TWIN_EXCEPTIONS = new Set([
  'de:designer_action_clip_filter_sepia_sepia',
  'de:designer_action_filter_diffuse_diffuse',
  'de:designer_action_filter_median_median',
  'de:designer_action_filter_mezzotint_mezzotint',
  'de:designer_action_filter_wind_wind',
  'de:designer_action_gen_audio_voiceover_voiceover',
  'de:designer_action_insert_audio_audio',
  'de:designer_action_insert_ellipse_ellipse',
  'de:designer_action_insert_polygon_polygon',
  'de:designer_action_insert_sticker_sticker',
  'de:designer_action_insert_video_video',
  'de:designer_action_layer_style_satin_satin',
  'es:designer_action_clip_filter_sepia_sepia',
  'es:designer_action_insert_audio_audio',
  'es:designer_action_insert_vector_vector',
  'fr:designer_action_insert_audio_audio',
  'fr:designer_action_insert_ellipse_ellipse',
  'fr:designer_action_insert_shape_rectangle',
  'fr:designer_action_insert_triangle_triangle',
  'fr:designer_action_layer_style_satin_satin',
  'id:designer_action_clip_filter_sepia_sepia',
  'id:designer_action_filter_emboss_emboss',
  'id:designer_action_filter_median_median',
  'id:designer_action_filter_mezzotint_mezzotint',
  'id:designer_action_filter_zigzag_zigzag',
  'id:designer_action_insert_audio_audio',
  'id:designer_action_insert_video_video',
  'id:designer_action_layer_new_artboard_artboard',
  'id:designer_action_layer_style_noise_noise',
  'id:designer_action_layer_style_satin_satin',
  'it:designer_action_insert_audio_audio',
  'it:designer_action_insert_video_video',
  'nl:designer_action_clip_filter_contrast_contrast',
  'nl:designer_action_clip_filter_sepia_sepia',
  'nl:designer_action_filter_facet_facet',
  'nl:designer_action_filter_mezzotint_mezzotint',
  'nl:designer_action_filter_wind_wind',
  'nl:designer_action_insert_audio_audio',
  'nl:designer_action_insert_sticker_sticker',
  'nl:designer_action_insert_vector_vector',
  'nl:designer_action_insert_video_video',
  'pl:designer_action_clip_filter_sepia_sepia',
  'pl:designer_action_layer_fill_gradient_gradient',
  'tr:designer_action_filter_solarize_solarize',
  'tr:designer_action_insert_video_video',
  'vi:designer_action_insert_video_video',
]);

describe('Designer generated action label catalogs (KAN-1910)', () => {
  it('carries every generated menu/palette label, translated, in every locale', () => {
    expect(ACTION_LABEL_KEYS).toHaveLength(165);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of ACTION_LABEL_KEYS) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale !== 'en' && !ACTION_LABEL_TWIN_EXCEPTIONS.has(`${locale}:${key}`)) {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });

  it('keeps every state-dependent generated key cataloged in every locale', () => {
    const store = createDesignerStore();
    const actionCtx = (overrides: Partial<DesignerActionCtx> = {}) =>
      ({
        showSafeZones: false,
        showRulers: false,
        showPagesBar: false,
        touchpadMode: false,
        aiActive: true,
        canShare: true,
        collabEnabled: false,
        inModal: false,
        canEditPixels: () => false,
        hasLastFilter: () => false,
        lastFilterLabel: () => 'Last Filter',
        hasSmartFilters: () => false,
        pdesignExporting: false,
        ...overrides,
      } as unknown as DesignerActionCtx);
    const generatedKeys = (ctx: DesignerActionCtx) => {
      const { result } = renderHook(() => useDesignerActions(store, ctx));
      return result.current.map(actionLabelKey);
    };

    // A selected, hidden, locked layer flips Layer ▸ Hide/Lock to their
    // "Show Layers" / "Unlock Layers" branches.
    store.getState().addElement({
      id: 'hidden-locked-layer', type: 'shape', shape: 'rect', x: 0, y: 0, width: 10, height: 10,
      rotation: 0, opacity: 1, locked: true, hidden: true,
    });
    store.getState().setSelectedIds(['hidden-locked-layer']);

    // Video mode flips File ▸ Convert to "Convert to Image Mode", and an active
    // collaboration session flips Tools ▸ Workspace to "Stop Sharing".
    const videoStore = createDesignerStore();
    videoStore.getState().setMode('video');
    const generatedVideoKeys = (ctx: DesignerActionCtx) => {
      const { result } = renderHook(() => useDesignerActions(videoStore, ctx));
      return result.current.map(actionLabelKey);
    };

    const keys = new Set([
      ...generatedKeys(actionCtx()),
      ...generatedKeys(actionCtx({ pdesignExporting: true })),
      ...generatedVideoKeys(actionCtx()),
      ...generatedVideoKeys(actionCtx({ collabEnabled: true })),
    ]);
    expect(keys.size).toBeGreaterThan(0);
    // These labels only exist in the states rendered above; assert they are
    // exercised so the loop below cannot pass by skipping a branch.
    expect(keys).toContain('designer_action_export_postmill_exporting_pdesign');
    expect(keys).toContain('designer_action_layer_hide_show_layers');
    expect(keys).toContain('designer_action_lock_toggle_unlock_layers');
    expect(keys).toContain('designer_action_convert_mode_convert_to_image_mode');
    expect(keys).toContain('designer_action_win_share_stop_sharing');

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      expect(
        [...keys].filter((key) => !catalog[key]),
        `${locale}: add the generated action label key to all 16 catalogs`
      ).toEqual([]);
    }
  });
});

describe('pending-tool hint translation catalogs', () => {
  it('uses a fixed-gender wrapper in Russian and Polish', () => {
    // The predicate must agree with a fixed-gender noun because the tool name
    // interpolated into {{tool}} can be neuter (e.g. Perspective Crop).
    expect(readCatalog('ru').tool_pending_hint).toBe('Инструмент «{{tool}}» пока недоступен');
    expect(readCatalog('pl').tool_pending_hint).toBe('Narzędzie „{{tool}}” nie jest jeszcze dostępne');
  });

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
  'designer_preflight_text_overlap',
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

    expect(locales).toHaveLength(16);
    expect(english[key]).toBe('Result sizing');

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

describe('Apply-result dialog translation catalogs', () => {
  it('translates designer_apply_result in every non-English locale', () => {
    const key = 'designer_apply_result';

    expect(english[key]).toBe('Apply result');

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
