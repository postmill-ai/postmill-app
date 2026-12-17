type HistoryPatch = Record<string, unknown>;

const hasAny = (patch: HistoryPatch, keys: string[]) => keys.some((key) => key in patch);

/**
 * History labels are stable machine keys, never display strings. The History
 * panel renders `t('designer_history_' + key, historyLabelDefault(key))`, so
 * catalogs carry the translations under `designer_history_<key>` and this map
 * is the English fallback (and the inventory of every valid key). When you
 * push a history entry, use one of these keys; `history-labels.parity.spec`
 * fails if a call site pushes a literal that is not listed here.
 */
export const HISTORY_LABEL_DEFAULTS = {
  add_adjustment_layer: 'Add adjustment layer',
  add_audio: 'Add audio',
  add_caption: 'Add caption',
  add_captions: 'Add captions',
  add_clip: 'Add clip',
  add_fill_layer: 'Add fill layer',
  add_format: 'Add format',
  add_group: 'Add group',
  add_icon: 'Add icon',
  add_image: 'Add image',
  add_image_clip: 'Add image clip',
  add_layer: 'Add layer',
  add_marker: 'Add marker',
  add_missing_elements: 'Add missing elements',
  add_page: 'Add page',
  add_paint_clip: 'Add paint clip',
  add_paint_layer: 'Add paint layer',
  add_path: 'Add path',
  add_shape: 'Add shape',
  add_shape_clip: 'Add shape clip',
  add_symbol: 'Add symbol',
  add_text: 'Add text',
  add_text_backdrop: 'Add text backdrop',
  add_text_clip: 'Add text clip',
  add_track: 'Add track',
  add_video_clip: 'Add video clip',
  adjust_image_filters: 'Adjust image filters',
  align_layers: 'Align layers',
  apply_ai_copy: 'Apply AI copy',
  apply_brand_color: 'Apply brand color',
  apply_brand_font: 'Apply brand font',
  apply_gradient: 'Apply gradient',
  apply_design_suggestion: 'Apply design suggestion',
  apply_text_style: 'Apply text style',
  assign_bulk_create_variables: 'Assign Bulk Create variables',
  background_texture: 'Background texture',
  bring_clip_forward: 'Bring clip forward',
  bring_clip_to_front: 'Bring clip to front',
  change_blend_mode: 'Change blend mode',
  change_canvas_background: 'Change canvas background',
  change_clip_color: 'Change clip color',
  change_clip_speed: 'Change clip speed',
  change_fill_color: 'Change fill color',
  change_focal_point: 'Change focal point',
  change_font_size: 'Change font size',
  change_grouping: 'Change grouping',
  change_layer_clipping: 'Change layer clipping',
  change_layer_lock: 'Change layer lock',
  change_layer_visibility: 'Change layer visibility',
  change_opacity: 'Change opacity',
  change_stroke_color: 'Change stroke color',
  change_text_auto_fit: 'Change text auto-fit',
  change_video_duration: 'Change video duration',
  change_volume: 'Change volume',
  clear_slot: 'Clear slot',
  convert_to_image: 'Convert to image',
  convert_to_outlines: 'Convert to outlines',
  convert_to_video: 'Convert to video',
  create_cutout_mask: 'Create cutout mask',
  create_symbol: 'Create symbol',
  crop_image: 'Crop image',
  cut_layers: 'Cut layers',
  darken_background: 'Darken background',
  delete_clip: 'Delete clip',
  delete_clips: 'Delete clips',
  delete_layer: 'Delete layer',
  delete_layers: 'Delete layers',
  delete_marker: 'Delete marker',
  delete_page: 'Delete page',
  delete_track: 'Delete track',
  detach_symbol: 'Detach symbol',
  distribute: 'Distribute',
  distribute_layers: 'Distribute layers',
  duplicate_clip: 'Duplicate clip',
  duplicate_format: 'Duplicate format',
  duplicate_layer: 'Duplicate layer',
  duplicate_layers: 'Duplicate layers',
  duplicate_page: 'Duplicate page',
  edit: 'Edit',
  edit_audio_fades: 'Edit audio fades',
  edit_character_references: 'Edit character references',
  edit_clip: 'Edit clip',
  edit_clip_effects: 'Edit clip effects',
  edit_clip_geometry: 'Edit clip geometry',
  edit_clip_timing: 'Edit clip timing',
  edit_layer: 'Edit layer',
  edit_layer_effects: 'Edit layer effects',
  edit_mask: 'Edit mask',
  edit_path: 'Edit path',
  edit_symbol: 'Edit symbol',
  edit_symbol_definition: 'Edit symbol definition',
  edit_text: 'Edit text',
  edit_text_effects: 'Edit text effects',
  expand_image: 'Expand image',
  expand_page: 'Expand page',
  fill_slot: 'Fill slot',
  flip_layer: 'Flip layer',
  format_text: 'Format text',
  freeze_format: 'Freeze format',
  freeze_frame: 'Freeze frame',
  generate_product_background: 'Generate product background',
  group_clips: 'Group clips',
  group_layers: 'Group layers',
  hide_track: 'Hide track',
  lock_track: 'Lock track',
  magic_grab: 'Magic Grab',
  mark_slot: 'Mark slot',
  move_clip: 'Move clip',
  move_layer: 'Move layer',
  move_layers: 'Move layers',
  move_motion_path_point: 'Move motion path point',
  mute_track: 'Mute track',
  new: 'New',
  nudge_clips: 'Nudge clips',
  nudge_layers: 'Nudge layers',
  open: 'Open',
  paste_animation: 'Paste animation',
  paste_clips: 'Paste clips',
  paste_keyframes: 'Paste keyframes',
  paste_layers: 'Paste layers',
  pathfinder: 'Pathfinder',
  record_motion_path: 'Record motion path',
  remove_background: 'Remove background',
  remove_format: 'Remove format',
  remove_text_backdrop: 'Remove text backdrop',
  rename_format: 'Rename format',
  rename_marker: 'Rename marker',
  rename_page: 'Rename page',
  rename_track: 'Rename track',
  reorder_layers: 'Reorder layers',
  reorder_pages: 'Reorder pages',
  replace_clip_media: 'Replace clip media',
  replace_image: 'Replace image',
  replace_media: 'Replace media',
  reset_crop: 'Reset crop',
  reset_layer_size: 'Reset layer size',
  resize_clip: 'Resize clip',
  resize_format: 'Resize format',
  resize_layer: 'Resize layer',
  restore_version: 'Restore version',
  retime_keyframe: 'Retime keyframe',
  ripple_delete: 'Ripple delete',
  rotate_clip: 'Rotate clip',
  rotate_layer: 'Rotate layer',
  send_clip_backward: 'Send clip backward',
  send_clip_to_back: 'Send clip to back',
  show_track: 'Show track',
  split_clip: 'Split clip',
  switch_brand_kit: 'Switch Brand Kit',
  switch_to_general_mode: 'Switch to General Mode',
  toggle_cutout_mask: 'Toggle cutout mask',
  trim_clip: 'Trim clip',
  turn_into_sticker: 'Turn into sticker',
  unfreeze_format: 'Unfreeze format',
  ungroup_clips: 'Ungroup clips',
  ungroup_layers: 'Ungroup layers',
  unlock_track: 'Unlock track',
  unmute_track: 'Unmute track',
} as const;

export type HistoryLabelKey = keyof typeof HISTORY_LABEL_DEFAULTS;

/** English fallback for a history label key; unknown keys render as-is. */
export const historyLabelDefault = (key: string): string =>
  (HISTORY_LABEL_DEFAULTS as Record<string, string>)[key] ?? key;

export const elementCreationHistoryLabel = (type: string): HistoryLabelKey => {
  const labels: Record<string, HistoryLabelKey> = {
    text: 'add_text',
    image: 'add_image',
    shape: 'add_shape',
    path: 'add_path',
    raster: 'add_paint_layer',
    icon: 'add_icon',
    symbol: 'add_symbol',
    group: 'add_group',
    fill: 'add_fill_layer',
    adjustment: 'add_adjustment_layer',
  };
  return labels[type] || 'add_layer';
};

export const clipCreationHistoryLabel = (type?: string): HistoryLabelKey => {
  const labels: Record<string, HistoryLabelKey> = {
    video: 'add_video_clip',
    audio: 'add_audio',
    image: 'add_image_clip',
    text: 'add_text_clip',
    caption: 'add_caption',
    shape: 'add_shape_clip',
    raster: 'add_paint_clip',
  };
  return (type && labels[type]) || 'add_clip';
};

export const elementPatchHistoryLabel = (patch: HistoryPatch): HistoryLabelKey => {
  if (hasAny(patch, ['text', 'richText', 'words'])) return 'edit_text';
  if (hasAny(patch, ['fill', 'fillGradient'])) return 'change_fill_color';
  if (hasAny(patch, ['stroke', 'textStroke'])) return 'change_stroke_color';
  if (hasAny(patch, [
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'textAlign',
    'lineHeight', 'letterSpacing', 'textTransform', 'verticalAlign',
    'underline', 'lineThrough', 'curve',
  ])) return 'format_text';
  if (hasAny(patch, ['autoFit', 'autoFitMinFontSize', 'autoFitPrevious', 'autoFitPreviousMinFontSize'])) {
    return 'change_text_auto_fit';
  }
  if (hasAny(patch, ['x', 'y'])) return 'move_layer';
  if (hasAny(patch, ['width', 'height'])) return 'resize_layer';
  if ('rotation' in patch) return 'rotate_layer';
  if ('opacity' in patch) return 'change_opacity';
  if (hasAny(patch, ['flipX', 'flipY'])) return 'flip_layer';
  if ('locked' in patch) return 'change_layer_lock';
  if ('hidden' in patch) return 'change_layer_visibility';
  if (hasAny(patch, ['parentId', 'groupId'])) return 'change_grouping';
  if ('blendMode' in patch) return 'change_blend_mode';
  if ('crop' in patch) return 'crop_image';
  if ('focalPoint' in patch) return 'change_focal_point';
  if (hasAny(patch, ['styles', 'textShadow', 'effects'])) return 'edit_layer_effects';
  if (hasAny(patch, ['src', 'fileId'])) return 'replace_media';
  return 'edit_layer';
};

export const clipPatchHistoryLabel = (patch: HistoryPatch): HistoryLabelKey => {
  if (hasAny(patch, ['text', 'richText', 'words'])) return 'edit_text';
  if (hasAny(patch, ['fill', 'fillGradient', 'stroke', 'textStroke'])) return 'change_clip_color';
  if (hasAny(patch, [
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'textAlign',
    'lineHeight', 'letterSpacing', 'textTransform',
  ])) return 'format_text';
  if (hasAny(patch, ['startMs', 'endMs', 'trimInMs'])) return 'edit_clip_timing';
  if (hasAny(patch, ['x', 'y'])) return 'move_clip';
  if (hasAny(patch, ['width', 'height'])) return 'resize_clip';
  if ('rotation' in patch) return 'rotate_clip';
  if ('opacity' in patch) return 'change_opacity';
  if ('volume' in patch) return 'change_volume';
  if (hasAny(patch, ['fadeInMs', 'fadeOutMs'])) return 'edit_audio_fades';
  if (hasAny(patch, ['speed', 'speedCurve'])) return 'change_clip_speed';
  if (hasAny(patch, ['src', 'fileId'])) return 'replace_clip_media';
  if (hasAny(patch, ['styles', 'filter', 'filters'])) return 'edit_clip_effects';
  return 'edit_clip';
};
