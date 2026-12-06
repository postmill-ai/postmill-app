'use client';

import { useMemo } from 'react';
import { flushSync } from 'react-dom';
import type { DesignerOutput, DesignerElement } from './designer.store';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { addText as addTextTo } from './add-text';
import {
  FILTER_FAMILY_ORDER,
  FILTER_FAMILY_LABELS,
  filtersInFamily,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/filter-descriptors';
import { layerActions } from './layer-actions';
import { buildShapeElement } from './tool-draw';
import { addShapeClipToTimeline } from './add-media-to-timeline';
import {
  alignmentFrame,
  distribute,
  type DistributeMode,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/align-distribute';

type DesignerStoreApi = ReturnType<
  typeof import('./designer.store').createDesignerStore
>;

export type DesignerMenu =
  | 'file'
  | 'edit'
  | 'view'
  | 'insert'
  | 'layer'
  | 'select'
  | 'filter'
  | 'tools'
  | 'help';

export interface DesignerAction {
  id: string;
  label: string | (() => string);
  menu: DesignerMenu;
  /** Groups items into a flyout sub-menu (e.g. 'New', 'Align', 'Arrange', 'Upscale'). */
  submenu?: string;
  /**
   * Deeper nesting, outermost first — e.g. `['New', 'Layer']` renders as
   * `Layer ▸ New ▸ Layer`. Takes precedence over `submenu`.
   */
  submenuPath?: string[];
  /** Divider key — a new value vs the previous item draws a separator. */
  group?: string;
  /** Display-only shortcut hint (the real keys live on the canvas / window handlers). */
  shortcut?: string;
  keywords?: string[];
  /** Read live state at call time — never close over a stale snapshot. */
  enabled?: () => boolean;
  checked?: () => boolean;
  run: () => void;
}

/**
 * UI state + modal/callback bridge the store can't own. Built in designer.tsx
 * and passed in fresh each render so `checked()`/`enabled()` see live values.
 */
export interface DesignerActionCtx {
  // live UI toggle values (designer-local)
  showSafeZones: boolean;
  showRulers: boolean;
  /** Effective Pages-bar visibility (image mode only). */
  showPagesBar: boolean;
  touchpadMode: boolean;
  aiActive: boolean;
  // Per-operation media-tool availability (the single status signal). Optimistic/fail-open:
  // returns true while loading or on a status outage, so a hiccup never greys every tool.
  // Undefined ctx → treat as available. detect-subject deliberately stays on `aiActive`
  // (it is AI-vision with a non-fatal center fallback, not a media-provider operation).
  mediaOperationAvailable?: (operation: string) => boolean;
  /**
   * Availability by TOOL category (text-to-video, text-to-music, …). A separate
   * accessor from the operations one above because they read different halves of
   * the media-tools status payload — reusing the wrong one reports everything as
   * available.
   */
  mediaToolAvailable?: (category: string) => boolean;
  canShare: boolean;
  collabEnabled: boolean;
  inModal: boolean; // setMedia/closeModal present
  // callbacks
  onNew: (mode: 'image' | 'video') => void;
  onNewCustom: () => void;
  onBackToDesigns?: () => void;
  returningToDesigns?: boolean;
  onOpenDesigns: () => void;
  onBrowseTemplates: () => void;
  onSave: () => void;
  /** Snapshot the current design as a named version (Feature: version history). */
  onSaveVersion: () => void;
  onSaveAsTemplate: () => void;
  onOpenMedia: () => void;
  /** Insert media of a specific kind, with the picker narrowed to match. */
  onInsertMedia: (kind: 'image' | 'sticker' | 'vector' | 'icon' | 'video' | 'audio') => void;
  onInsertQrCode: () => void;
  onExport: () => void;
  onBulkCreate: () => void;
  /** Download the saved design as a `.pdesign` interchange file (async bundle job). */
  onExportPostmill: () => void;
  /** True while a .pdesign export job is running — drives the menu action's in-progress label. */
  pdesignExporting?: boolean;
  /** Import a `.pdesign` / `.json` design file as a new design. */
  onImportDesign: () => void;
  onUseInPost?: () => void;
  onClose?: () => void;
  onCanvasProperties: () => void;
  onTogglePanel: (id: string) => void;
  onToggleInspector: () => void;
  onToggleSafeZones: () => void;
  onToggleRulers: () => void;
  onTogglePagesBar: () => void;
  onToggleTouchpadMode: () => void;
  onToggleSnap: () => void;
  onFitToScreen: () => void;
  onActualSize: () => void;
  onShortcuts: () => void;
  onConvertMode: () => void;
  /** Replace the selected text layer with `path` outlines of its glyphs. */
  onTextToOutlines: () => void;
  onToggleShare: () => void;
  // Pixel operations — Select, Edit ▸ Fill/Stroke and the Filter menu. The host
  // owns them because they need the Konva stage (to rasterize) and modals (to
  // ask before rasterizing, and to collect parameters).
  onSelectAll: () => void;
  onSelectInverse: () => void;
  /** False when nothing is selected, or the selection can't take pixels. */
  canEditPixels: () => boolean;
  onFill: () => void;
  onStroke: () => void;
  /** Open (or immediately run) a filter by id. */
  onFilter: (id: string) => void;
  onLastFilter: () => void;
  hasLastFilter: () => boolean;
  lastFilterLabel: () => string;
  /** Discard a layer's non-destructive filter recipe, keeping the pixels. */
  onFlattenFilters: () => void;
  hasSmartFilters: () => boolean;
  // AI image tools (operate on the single selected image)
  onAiGenerate: () => void;
  onAiRemoveBg: () => void;
  onAiUpscale: (scale: number) => void;
  onAiInpaint: () => void;
  /** Open the Expand Image (AI outpaint) mode dialog for the selected image. */
  onAiOutpaint: () => void;
  onAiDetectSubject: () => void;
  onPathfinderFailure?: () => void;
}

const resolveLabel = (a: DesignerAction): string =>
  typeof a.label === 'function' ? a.label() : a.label;

export const actionLabel = resolveLabel;

const MENU_LABELS: Record<DesignerMenu, string> = {
  file: 'File',
  edit: 'Edit',
  view: 'View',
  insert: 'Insert',
  layer: 'Layer',
  select: 'Select',
  filter: 'Filter',
  tools: 'Tools',
  help: 'Help',
};

export const menuLabel = (m: DesignerMenu) => MENU_LABELS[m];

const MENU_LABEL_KEYS: Record<DesignerMenu, string> = {
  file: 'designer_menu_file',
  edit: 'designer_menu_edit',
  view: 'designer_menu_view',
  insert: 'designer_menu_insert',
  layer: 'designer_menu_layer',
  select: 'designer_menu_select',
  filter: 'designer_menu_filter',
  tools: 'designer_menu_tools',
  help: 'designer_menu_help',
};

/** i18n key for a top-level menu label — used at render sites (menu-bar, command-palette). */
export const menuLabelKey = (m: DesignerMenu) => MENU_LABEL_KEYS[m];

const SUBMENU_LABEL_KEYS: Record<string, string> = {
  New: 'designer_submenu_new',
  Format: 'designer_menu_format',
  'Generate Audio': 'designer_submenu_generate_audio',
  Options: 'designer_menu_options',
  Upscale: 'designer_submenu_upscale',
};

/** i18n key for a submenu heading (e.g. New / Align / Arrange / Upscale). */
export const submenuLabelKey = (name: string) =>
  SUBMENU_LABEL_KEYS[name] ?? `designer_submenu_${slugLabel(name)}`;

// Labels that already have a reusable i18n key elsewhere in the app — avoid coining a
// duplicate key for the exact same English word.
const REUSED_ACTION_LABEL_KEYS: Record<string, string> = {
  Image: 'provider_chip_image',
  Video: 'provider_chip_video',
  Text: 'provider_chip_text',
  Save: 'save',
  'Save as Template': 'save_as_template',
  'Back to designs': 'designer_back_to_designs',
  Close: 'close',
  Copy: 'copy',
  Delete: 'delete',
  Group: 'group',
  AI: 'ai',
};

const slugLabel = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'label';

/**
 * i18n key for a menu action's *current* label — id-scoped so it never collides across
 * actions, and includes the resolved text so state-dependent labels (e.g. Lock/Unlock,
 * Convert to Video/Image Mode) resolve to distinct keys per state. Data-only helper (no
 * hook call) — actions.ts stays a plain data module; translation happens at the render
 * site (menu-bar.tsx / command-palette.tsx) via `t(actionLabelKey(action), actionLabel(action))`.
 */
export const actionLabelKey = (a: DesignerAction): string => {
  const label = resolveLabel(a);
  return REUSED_ACTION_LABEL_KEYS[label] ?? `designer_action_${a.id.replace(/-/g, '_')}_${slugLabel(label)}`;
};

/** Top-level menu order (drives the bar + the mobile overflow split). */
/** The Designer's page on the public docs site (`docs/user-guide/media/designer.md`). */
export const DESIGNER_DOCS_URL = 'https://docs.postmill.ai/user-guide/media/designer';

export const MENU_ORDER: DesignerMenu[] = [
  'file',
  'edit',
  'view',
  'insert',
  'layer',
  'select',
  'filter',
  'tools',
  'help',
];

export const useDesignerActions = (
  store: DesignerStoreApi,
  ctx: DesignerActionCtx
): DesignerAction[] => {
  return useMemo(() => {
    // Per-operation media availability (optimistic/fail-open default: available).
    const mediaOp = (operation: string): boolean =>
      ctx.mediaOperationAvailable?.(operation) ?? true;
    const mediaTool = (category: string) =>
      ctx.mediaToolAvailable?.(category) ?? true;
    const isVideoDoc = () => store.getState().doc.mode === 'video';
    // Live derivation — call inside run/enabled/checked, never cache.
    const live = () => {
      const st = store.getState();
      const out = st.doc.outputs[st.currentOutput] as DesignerOutput | undefined;
      const children =
        out && 'children' in out ? pageChildren(out as DesignerOutput, st.currentPage) : [];
      const selectedEls = children.filter((c) => st.selectedIds.includes(c.id));
      return {
        st,
        out,
        children,
        selectedEls,
        hasSelection: st.selectedIds.length > 0,
        singleImageSelected:
          selectedEls.length === 1 && selectedEls[0].type === 'image',
        singleTextSelected:
          selectedEls.length === 1 && selectedEls[0].type === 'text',
        mode: st.doc.mode,
      };
    };

    // Works in both modes: an image doc gets an element, a video doc gets a text
    // clip on its text track. See `add-text.ts`.
    const addText = () => {
      addTextTo(store as never);
    };

    // ── Video clip filters ─────────────────────────────────────────────────
    // The pixel filters below are gated on an image-mode element selection
    // (selectedIds), which a video document never has — so in video mode the
    // whole Filter menu was dead. A selected CLIP takes the same six filter
    // tokens the clip inspector writes; this bridges the menu to them.
    const selectedVideoClip = () => {
      const st = store.getState();
      if (st.doc.mode !== 'video' || !st.selectedClip) return null;
      const sel = st.selectedClip;
      const vo = st.doc.outputs[sel.outputIndex] as any;
      const clip = vo?.tracks
        ?.find((t: any) => t.id === sel.trackId)
        ?.clips?.find((c: any) => c.id === sel.clipId);
      return clip ? { sel, clip } : null;
    };
    const clipHasFilter = (prefix: string) => {
      const found = selectedVideoClip();
      if (!found) return false;
      return ((found.clip.filters || []) as string[]).some(
        (f) => f === prefix || f.startsWith(prefix + ':')
      );
    };
    const toggleClipFilter = (prefix: string, token: string) => {
      const found = selectedVideoClip();
      if (!found) return;
      const filters = (found.clip.filters || []) as string[];
      const rest = filters.filter((f) => !(f === prefix || f.startsWith(prefix + ':')));
      // Untouched by the filter-out → the prefix was absent: toggle ON.
      const next = rest.length === filters.length ? [...rest, token] : rest;
      store
        .getState()
        .updateClip(found.sel.outputIndex, found.sel.trackId, found.sel.clipId, { filters: next });
    };

    // One builder for every shape kind, shared with the drag-to-draw tools so
    // a menu-inserted star carries the same defaults a drawn one does. Dual-mode
    // like Insert ▸ Text: an image doc gets an element, a video doc gets a
    // shape clip on a shape track (add-media-to-timeline.ts).
    const insertShape = (toolId: string, size: { width: number; height: number }) => {
      const st = store.getState();
      if (st.doc.mode === 'video') {
        addShapeClipToTimeline(store, toolId, size);
        return;
      }
      const out = st.doc.outputs[st.currentOutput];
      st.addElement(
        buildShapeElement(toolId, {
          x: out.width / 2 - size.width / 2,
          y: out.height / 2 - size.height / 2,
          width: size.width,
          height: size.height,
        })
      );
    };

    /**
     * Align against a frame: the selection's own bounding box when more than
     * one element is selected (Figma-style), the canvas when exactly one is.
     */
    const alignSelected = (fn: (el: DesignerElement, frame: { x: number; y: number; width: number; height: number }) => Partial<DesignerElement>) => {
      const st = store.getState();
      const out = st.doc.outputs[st.currentOutput] as DesignerOutput;
      const pageEls = pageChildren(out, st.currentPage);
      const selected = st.selectedIds
        .map((id) => pageEls.find((c) => c.id === id))
        .filter((e): e is DesignerElement => !!e);
      const frame = alignmentFrame(selected, out);
      st.selectedIds.forEach((id) => {
        const el = pageEls.find((c) => c.id === id);
        if (el) st.updateElement(id, fn(el, frame));
      });
    };

    /**
     * Spread the selection evenly. The geometry is shared and pure; what
     * happens here is only turning the answer back into element updates.
     */
    const distributeSelected = (mode: DistributeMode) => {
      const st = store.getState();
      const out = st.doc.outputs[st.currentOutput] as DesignerOutput;
      const pageEls = pageChildren(out, st.currentPage);
      const boxes = st.selectedIds
        .map((id) => pageEls.find((c) => c.id === id))
        .filter((e): e is DesignerElement => !!e)
        .map((e) => ({ id: e.id, x: e.x, y: e.y, width: e.width, height: e.height }));
      const moves = distribute(boxes, mode);
      for (const [id, patch] of Object.entries(moves)) st.updateElement(id, patch);
      st.pushHistory('Distribute');
    };

    const a: DesignerAction[] = [
      // ---------------- File ----------------
      { id: 'new-image', label: 'Image', menu: 'file', submenu: 'New', keywords: ['new', 'blank'], run: () => ctx.onNew('image') },
      { id: 'new-video', label: 'Video', menu: 'file', submenu: 'New', keywords: ['new', 'video'], run: () => ctx.onNew('video') },
      { id: 'new-custom', label: 'Custom Size…', menu: 'file', submenu: 'New', keywords: ['new', 'custom', 'size'], run: ctx.onNewCustom },
      { id: 'open-design', label: 'Open Design…', menu: 'file', group: 'open', keywords: ['open', 'my designs'], run: ctx.onOpenDesigns },
      { id: 'browse-templates', label: 'Browse Templates…', menu: 'file', group: 'open', keywords: ['template', 'browse'], run: ctx.onBrowseTemplates },
      ...(!ctx.inModal && ctx.onBackToDesigns ? [{ id: 'back-to-designs', label: 'Back to designs', menu: 'file' as const, group: 'open', keywords: ['back', 'home', 'start', 'recent designs'], enabled: () => !ctx.returningToDesigns, run: ctx.onBackToDesigns }] : []),
      { id: 'save', label: 'Save', menu: 'file', group: 'save', shortcut: '⌘S', keywords: ['save'], run: ctx.onSave },
      { id: 'save-version', label: 'Save Version…', menu: 'file', group: 'save', keywords: ['version', 'snapshot', 'history'], enabled: () => !!store.getState().designId, run: ctx.onSaveVersion },
      { id: 'save-as-template', label: 'Save as Template', menu: 'file', group: 'save', keywords: ['template', 'save as'], run: ctx.onSaveAsTemplate },
      { id: 'import-media', label: 'Import Media…', menu: 'file', group: 'io', keywords: ['import', 'media', 'upload'], run: ctx.onOpenMedia },
      { id: 'export', label: 'Export…', menu: 'file', group: 'io', shortcut: '⌘E', keywords: ['export', 'download'], run: ctx.onExport },
      { id: 'bulk-create', label: 'Bulk Create…', menu: 'file', group: 'io', keywords: ['bulk', 'csv', 'tsv', 'spreadsheet', 'variations'], enabled: () => !isVideoDoc(), run: ctx.onBulkCreate },
      { id: 'export-postmill', label: () => (ctx.pdesignExporting ? 'Exporting .pdesign…' : 'Export .pdesign…'), menu: 'file', group: 'io', keywords: ['export', 'pdesign', 'design file', 'download'], enabled: () => !ctx.pdesignExporting, run: ctx.onExportPostmill },
      { id: 'import-design', label: 'Import Design File…', menu: 'file', group: 'io', keywords: ['import', 'pdesign', 'json', 'design file', 'open'], run: ctx.onImportDesign },
      ...(ctx.onUseInPost ? [{ id: 'use-in-post', label: 'Use in Post', menu: 'file' as const, group: 'io', keywords: ['post', 'use'], run: ctx.onUseInPost }] : []),
      ...(ctx.onClose ? [{ id: 'close', label: 'Close', menu: 'file' as const, group: 'close', keywords: ['close', 'exit'], run: ctx.onClose }] : []),

      // ---------------- Edit ----------------
      { id: 'undo', label: 'Undo', menu: 'edit', shortcut: '⌘Z', keywords: ['undo'], enabled: () => store.getState().historyIndex > 0, run: () => store.getState().undo() },
      { id: 'redo', label: 'Redo', menu: 'edit', shortcut: '⇧⌘Z', keywords: ['redo'], enabled: () => { const s = store.getState(); return s.historyIndex < s.history.length - 1; }, run: () => store.getState().redo() },
      { id: 'cut', label: 'Cut', menu: 'edit', group: 'clip', shortcut: '⌘X', keywords: ['cut'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => store.getState().cutSelection() },
      { id: 'copy', label: 'Copy', menu: 'edit', group: 'clip', shortcut: '⌘C', keywords: ['copy'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => store.getState().copySelection() },
      { id: 'paste', label: 'Paste', menu: 'edit', group: 'clip', shortcut: '⌘V', keywords: ['paste'], enabled: () => !isVideoDoc() && store.getState().clipboard.length > 0, run: () => store.getState().paste() },
      { id: 'duplicate', label: 'Duplicate', menu: 'edit', group: 'clip', shortcut: '⌘J', keywords: ['duplicate'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => { const st = store.getState(); st.duplicateElements(st.selectedIds); } },
      { id: 'delete', label: 'Delete', menu: 'edit', group: 'clip', keywords: ['delete', 'remove'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => { const st = store.getState(); [...st.selectedIds].forEach((id) => st.removeElement(id)); } },
      { id: 'fill', label: 'Fill…', menu: 'edit', group: 'pixels', shortcut: '⇧F5', keywords: ['fill', 'color', 'pattern'], enabled: () => ctx.canEditPixels(), run: () => ctx.onFill() },
      { id: 'stroke', label: 'Stroke…', menu: 'edit', group: 'pixels', keywords: ['stroke', 'outline', 'border'], enabled: () => ctx.canEditPixels(), run: () => ctx.onStroke() },

      // ---------------- Select ----------------
      // Photoshop's Select menu acts on the PIXEL selection; the two layer
      // commands that used to sit in Edit move here as All/Deselect Layers.
      // Pixel selection has no consumer in a video document (every pixel op is
      // image-only), so the whole group is gated off there.
      { id: 'select-all-pixels', label: 'All', menu: 'select', group: 'pixels', shortcut: '⌘A', keywords: ['select all', 'everything'], enabled: () => !isVideoDoc(), run: () => ctx.onSelectAll() },
      { id: 'select-deselect', label: 'Deselect', menu: 'select', group: 'pixels', shortcut: '⌘D', keywords: ['deselect', 'none'], enabled: () => !isVideoDoc() && !!store.getState().selection, run: () => store.getState().setSelection(null) },
      { id: 'select-reselect', label: 'Reselect', menu: 'select', group: 'pixels', shortcut: '⇧⌘D', keywords: ['reselect', 'restore'], enabled: () => !isVideoDoc() && !store.getState().selection && !!store.getState().lastSelection, run: () => { const st = store.getState(); if (st.lastSelection) st.setSelection(st.lastSelection); } },
      { id: 'select-inverse', label: 'Inverse', menu: 'select', group: 'pixels', shortcut: '⇧⌘I', keywords: ['inverse', 'invert selection'], enabled: () => !isVideoDoc() && !!store.getState().selection, run: () => ctx.onSelectInverse() },
      { id: 'select-all-layers', label: 'All Layers', menu: 'select', group: 'layers', shortcut: '⌥⌘A', keywords: ['select all layers'], enabled: () => !isVideoDoc(), run: () => { const st = store.getState(); const out = st.doc.outputs[st.currentOutput] as DesignerOutput; if ('children' in out) st.setSelectedIds(pageChildren(out, st.currentPage).filter((c) => !c.hidden).map((c) => c.id)); } },
      { id: 'select-deselect-layers', label: 'Deselect Layers', menu: 'select', group: 'layers', keywords: ['deselect layers'], enabled: () => live().hasSelection, run: () => store.getState().setSelectedIds([]) },

      // ---------------- Filter ----------------
      // Generated from the descriptor table so the menu and the implementations
      // cannot drift; each family becomes a submenu, as Photoshop lays them out.
      { id: 'filter-last', label: ctx.lastFilterLabel, menu: 'filter', group: 'last', shortcut: '⌃⌘F', keywords: ['last filter', 'repeat'], enabled: () => ctx.hasLastFilter() && ctx.canEditPixels(), run: ctx.onLastFilter },
      { id: 'filter-flatten', label: 'Flatten Filters', menu: 'filter', group: 'last', keywords: ['flatten', 'rasterize', 'smart filters'], enabled: () => ctx.hasSmartFilters(), run: ctx.onFlattenFilters },
      // With nothing selected the whole family list renders grey and reads as
      // broken. In image mode, say what's missing instead — one enabled,
      // explanatory item. (Video mode keeps the list plus the Clip submenu
      // below; a selected clip is its target there, not an element.)
      ...(!isVideoDoc() && !live().hasSelection
        ? [{
            id: 'filter-select-layer-hint',
            label: 'Select a layer to apply filters',
            menu: 'filter' as const,
            group: 'hint',
            keywords: ['filter', 'select', 'layer'],
            run: () => {},
          }]
        : FILTER_FAMILY_ORDER.flatMap((family) =>
            filtersInFamily(family).map((f) => ({
              id: `filter-${f.id}`,
              label: f.label,
              menu: 'filter' as const,
              submenuPath: [FILTER_FAMILY_LABELS[family]],
              group: family,
              keywords: ['filter', family, f.label.toLowerCase()],
              enabled: () => ctx.canEditPixels(),
              run: () => ctx.onFilter(f.id),
            }))
          )),
      // Clip-aware parallel path (video mode): the six tokens the clip
      // inspector writes, toggled on the selected clip. Values are the
      // canonical "on" settings — fine-tuning stays on the inspector sliders.
      ...([
        ['grayscale', 'Grayscale', 'grayscale'],
        ['sepia', 'Sepia', 'sepia'],
        ['blur', 'Blur', 'blur:2'],
        ['brightness', 'Brightness', 'brightness:1.2'],
        ['contrast', 'Contrast', 'contrast:1.25'],
        ['saturate', 'Saturate', 'saturate:1.4'],
      ] as const).map(([prefix, label, token]) => ({
        id: `clip-filter-${prefix}`,
        label,
        menu: 'filter' as const,
        submenu: 'Clip',
        group: 'clip',
        keywords: ['filter', 'clip', label.toLowerCase()],
        enabled: () => !!selectedVideoClip(),
        checked: () => clipHasFilter(prefix),
        run: () => toggleClipFilter(prefix, token),
      })),

      // ---------------- View ----------------
      { id: 'zoom-in', label: 'Zoom In', menu: 'view', group: 'zoom', shortcut: '⌘+', keywords: ['zoom in'], run: () => { const st = store.getState(); st.setZoom(st.zoom * 1.2); } },
      { id: 'zoom-out', label: 'Zoom Out', menu: 'view', group: 'zoom', shortcut: '⌘-', keywords: ['zoom out'], run: () => { const st = store.getState(); st.setZoom(st.zoom / 1.2); } },
      { id: 'fit-screen', label: 'Fit to Screen', menu: 'view', group: 'zoom', shortcut: '⌘0', keywords: ['fit', 'screen'], run: ctx.onFitToScreen },
      { id: 'actual-size', label: 'Actual Size (100%)', menu: 'view', group: 'zoom', keywords: ['actual', '100', 'reset zoom'], run: ctx.onActualSize },
      { id: 'view-touchpad-mode', label: 'Touchpad mode', menu: 'view', group: 'zoom', keywords: ['touchpad', 'trackpad', 'swipe', 'pan', 'pinch'], checked: () => ctx.touchpadMode, run: ctx.onToggleTouchpadMode },
      { id: 'view-safe-zones', label: 'Safe Zones', menu: 'view', group: 'overlay', keywords: ['safe zones'], checked: () => ctx.showSafeZones, run: ctx.onToggleSafeZones },
      { id: 'view-rulers', label: 'Rulers', menu: 'view', group: 'overlay', keywords: ['rulers'], checked: () => ctx.showRulers, run: ctx.onToggleRulers },
      { id: 'view-pages', label: 'Pages / Carousel', menu: 'view', group: 'overlay', keywords: ['pages', 'carousel', 'slides'], checked: () => ctx.showPagesBar, enabled: () => !isVideoDoc(), run: ctx.onTogglePagesBar },
      // The rulers you could read but never pull a guide out of, and the grid
      // that didn't exist.
      { id: 'view-grid', label: 'Grid', menu: 'view', group: 'overlay', keywords: ['grid'], checked: () => store.getState().showGrid, run: () => { const st = store.getState(); st.setShowGrid(!st.showGrid); } },
      { id: 'view-snap-grid', label: 'Snap to Grid', menu: 'view', group: 'overlay', keywords: ['snap', 'grid'], checked: () => store.getState().snapToGrid, run: () => { const st = store.getState(); st.setSnapToGrid(!st.snapToGrid); } },
      { id: 'view-clear-guides', label: 'Clear Guides', menu: 'view', group: 'overlay', keywords: ['guides', 'clear'], run: () => store.getState().clearGuides() },
      { id: 'command-palette', label: 'Command Palette', menu: 'help', group: 'commands', shortcut: '⌘K', keywords: ['command', 'palette'], run: () => { if (typeof window !== 'undefined') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true })); } },

      // ---------------- Insert ----------------
      { id: 'insert-text', label: 'Text', menu: 'insert', keywords: ['text'], run: addText },
      // The Shape tool's whole palette, at a sensible default size — the menu
      // used to offer nothing but a rect.
      { id: 'insert-shape', label: 'Rectangle', menu: 'insert', submenuPath: ['Shapes'], keywords: ['shape', 'rectangle'], run: () => insertShape('shape-rect', { width: 100, height: 100 }) },
      { id: 'insert-ellipse', label: 'Ellipse', menu: 'insert', submenuPath: ['Shapes'], keywords: ['shape', 'ellipse', 'circle', 'oval'], run: () => insertShape('shape-ellipse', { width: 140, height: 100 }) },
      { id: 'insert-triangle', label: 'Triangle', menu: 'insert', submenuPath: ['Shapes'], keywords: ['shape', 'triangle'], run: () => insertShape('shape-triangle', { width: 120, height: 100 }) },
      { id: 'insert-polygon', label: 'Polygon', menu: 'insert', submenuPath: ['Shapes'], keywords: ['shape', 'polygon', 'hexagon'], run: () => insertShape('shape-polygon', { width: 120, height: 120 }) },
      { id: 'insert-star', label: 'Star', menu: 'insert', submenuPath: ['Shapes'], keywords: ['shape', 'star'], run: () => insertShape('shape-star', { width: 140, height: 140 }) },
      { id: 'insert-line', label: 'Line', menu: 'insert', submenuPath: ['Shapes'], keywords: ['shape', 'line', 'rule'], run: () => insertShape('shape-line', { width: 160, height: 0 }) },
      // Image-kind inserts work in both modes: in a video document the pick
      // lands on the timeline as an image clip (see designer.tsx onInsertMedia).
      { id: 'insert-image', label: 'Image…', menu: 'insert', keywords: ['image', 'photo'], run: () => ctx.onInsertMedia('image') },
      { id: 'insert-qr-code', label: 'QR Code…', menu: 'insert', keywords: ['qr', 'code', 'url', 'link'], run: ctx.onInsertQrCode },
      // Timeline media: only a video document has somewhere to put these.
      { id: 'insert-video', label: 'Video…', menu: 'insert', keywords: ['video', 'clip', 'footage'], enabled: () => live().mode === 'video', run: () => ctx.onInsertMedia('video') },
      { id: 'insert-audio', label: 'Audio…', menu: 'insert', keywords: ['audio', 'music', 'sound', 'track'], enabled: () => live().mode === 'video', run: () => ctx.onInsertMedia('audio') },
      { id: 'insert-icon', label: 'Icon', menu: 'insert', keywords: ['icon'], enabled: () => live().mode === 'image', run: () => ctx.onTogglePanel('icons') },
      { id: 'insert-stock-icon', label: 'Stock Icon…', menu: 'insert', keywords: ['icon', 'iconify', 'stock'], run: () => ctx.onInsertMedia('icon') },
      { id: 'insert-sticker', label: 'Sticker…', menu: 'insert', keywords: ['sticker'], run: () => ctx.onInsertMedia('sticker') },
      { id: 'insert-vector', label: 'Vector…', menu: 'insert', keywords: ['vector', 'svg', 'illustration'], enabled: () => live().mode === 'image', run: () => ctx.onInsertMedia('vector') },

      // ---------------- Format ----------------
      { id: 'canvas-properties', label: 'Canvas Properties…', menu: 'file', submenuPath: ['Format'], group: 'canvas', keywords: ['canvas', 'properties', 'size', 'background'], run: ctx.onCanvasProperties },
      // Distribute — align's missing half. Three or more, because the two
      // outermost define the span and never move.
      { id: 'distribute-h-centers', label: 'Horizontal Centers', menu: 'file', submenuPath: ['Format'], group: 'distribute', keywords: ['distribute', 'horizontal', 'spread'], enabled: () => !isVideoDoc() && store.getState().selectedIds.length >= 3, run: () => distributeSelected('horizontal-centers') },
      { id: 'distribute-v-centers', label: 'Vertical Centers', menu: 'file', submenuPath: ['Format'], group: 'distribute', keywords: ['distribute', 'vertical', 'spread'], enabled: () => !isVideoDoc() && store.getState().selectedIds.length >= 3, run: () => distributeSelected('vertical-centers') },
      { id: 'distribute-h-gaps', label: 'Horizontal Spacing', menu: 'file', submenuPath: ['Format'], group: 'distribute', keywords: ['distribute', 'spacing', 'gaps'], enabled: () => !isVideoDoc() && store.getState().selectedIds.length >= 3, run: () => distributeSelected('horizontal-gaps') },
      { id: 'distribute-v-gaps', label: 'Vertical Spacing', menu: 'file', submenuPath: ['Format'], group: 'distribute', keywords: ['distribute', 'spacing', 'gaps'], enabled: () => !isVideoDoc() && store.getState().selectedIds.length >= 3, run: () => distributeSelected('vertical-gaps') },
      { id: 'align-left', label: 'Left', menu: 'file', submenuPath: ['Format'], group: 'align', keywords: ['align left'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => alignSelected((el, f) => ({ x: f.x })) },
      { id: 'align-center-h', label: 'Center', menu: 'file', submenuPath: ['Format'], group: 'align', keywords: ['align center'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => alignSelected((el, f) => ({ x: f.x + (f.width - el.width) / 2 })) },
      { id: 'align-right', label: 'Right', menu: 'file', submenuPath: ['Format'], group: 'align', keywords: ['align right'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => alignSelected((el, f) => ({ x: f.x + f.width - el.width })) },
      { id: 'align-top', label: 'Top', menu: 'file', submenuPath: ['Format'], group: 'align', keywords: ['align top'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => alignSelected((el, f) => ({ y: f.y })) },
      { id: 'align-middle', label: 'Middle', menu: 'file', submenuPath: ['Format'], group: 'align', keywords: ['align middle'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => alignSelected((el, f) => ({ y: f.y + (f.height - el.height) / 2 })) },
      { id: 'align-bottom', label: 'Bottom', menu: 'file', submenuPath: ['Format'], group: 'align', keywords: ['align bottom'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => alignSelected((el, f) => ({ y: f.y + f.height - el.height })) },
      // ── Layer menu ────────────────────────────────────────────────────────
      // Group / Ungroup / Lock live here rather than on Format, matching
      // Photoshop and keeping one home per command (the ⌘K palette flattens
      // submenus, so duplicates there read as ambiguous).
      ...layerActions(store, live, ctx.onPathfinderFailure),

      { id: 'bring-front', label: 'Bring to Front', menu: 'file', submenuPath: ['Format'], group: 'arrange', keywords: ['front', 'order'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => { const st = store.getState(); st.reorder(st.selectedIds, 'front'); } },
      { id: 'bring-forward', label: 'Bring Forward', menu: 'file', submenuPath: ['Format'], group: 'arrange', keywords: ['forward', 'order'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => { const st = store.getState(); st.reorder(st.selectedIds, 'forward'); } },
      { id: 'send-backward', label: 'Send Backward', menu: 'file', submenuPath: ['Format'], group: 'arrange', keywords: ['backward', 'order'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => { const st = store.getState(); st.reorder(st.selectedIds, 'backward'); } },
      { id: 'send-back', label: 'Send to Back', menu: 'file', submenuPath: ['Format'], group: 'arrange', keywords: ['back', 'order'], enabled: () => !isVideoDoc() && live().hasSelection, run: () => { const st = store.getState(); st.reorder(st.selectedIds, 'back'); } },
      { id: 'convert-mode', label: () => (store.getState().doc.mode === 'image' ? 'Edit as Video' : 'Convert to Image Mode'), menu: 'file', submenuPath: ['Format'], group: 'mode', keywords: ['edit', 'convert', 'video', 'image', 'mode'], run: ctx.onConvertMode },

      // ---------------- Options ----------------
      { id: 'opt-snap', label: 'Snap to Guides', menu: 'file', submenuPath: ['Options'], group: 'overlay', keywords: ['snap', 'guides'], checked: () => store.getState().snapEnabled, run: ctx.onToggleSnap },
      { id: 'opt-format-only', label: 'Edit Format Only', menu: 'file', submenuPath: ['Options'], group: 'edit', keywords: ['format only', 'all formats'], checked: () => store.getState().editFormatOnly, run: () => { const st = store.getState(); st.setEditFormatOnly(!st.editFormatOnly); } },
      { id: 'opt-brand', label: 'Brand Enforcement', menu: 'file', submenuPath: ['Options'], group: 'edit', keywords: ['brand'], checked: () => store.getState().brandEnforcement, run: () => { const st = store.getState(); st.setBrandEnforcement(!st.brandEnforcement); } },

      // ---------------- Tools ----------------
      { id: 'ai-generate', label: 'Generate Image…', menu: 'tools', group: 'gen', keywords: ['ai', 'generate', 'image'], enabled: () => mediaOp('image'), run: ctx.onAiGenerate },
      // Video-document generation. The dialogs live on the timeline, which owns
      // the logic for landing a finished asset onto a track — the menu asks it
      // to open one rather than duplicating any of that.
      { id: 'gen-video', label: 'Generate Video…', menu: 'tools', group: 'gen', keywords: ['ai', 'generate', 'video'], enabled: () => isVideoDoc() && mediaTool('text-to-video'), run: () => store.getState().requestGenerate('video') },
      { id: 'gen-audio-music', label: 'Music…', menu: 'tools', submenuPath: ['Generate Audio'], group: 'gen', keywords: ['ai', 'generate', 'audio', 'music', 'soundtrack'], enabled: () => isVideoDoc() && mediaTool('text-to-music'), run: () => store.getState().requestGenerate('music') },
      { id: 'gen-audio-voiceover', label: 'Voiceover…', menu: 'tools', submenuPath: ['Generate Audio'], group: 'gen', keywords: ['ai', 'generate', 'audio', 'voiceover', 'speech', 'tts'], enabled: () => isVideoDoc() && mediaOp('tts'), run: () => store.getState().requestGenerate('voiceover') },
      // Mic recording needs no provider — only a browser with MediaRecorder.
      { id: 'record-voiceover', label: 'Record Voiceover…', menu: 'tools', submenuPath: ['Generate Audio'], group: 'gen', keywords: ['record', 'microphone', 'mic', 'audio', 'voiceover'], enabled: () => isVideoDoc() && typeof MediaRecorder !== 'undefined', run: () => store.getState().requestGenerate('record-voiceover') },
      // The one vector operation that cannot happen in the browser: glyph
      // contours come from the font file, which only the server has.
      { id: 'text-to-outlines', label: 'Convert Text to Outlines', menu: 'tools', group: 'vector', keywords: ['outline', 'vector', 'text', 'convert', 'curves'], enabled: () => live().singleTextSelected, run: ctx.onTextToOutlines },
      { id: 'ai-remove-bg', label: 'Remove Background', menu: 'tools', group: 'ai', keywords: ['ai', 'background', 'remove'], enabled: () => mediaOp('bg-remove') && live().singleImageSelected, run: ctx.onAiRemoveBg },
      { id: 'ai-upscale-2x', label: '2×', menu: 'tools', submenu: 'Upscale', group: 'ai', keywords: ['ai', 'upscale'], enabled: () => mediaOp('upscale') && live().singleImageSelected, run: () => ctx.onAiUpscale(2) },
      { id: 'ai-upscale-4x', label: '4×', menu: 'tools', submenu: 'Upscale', group: 'ai', keywords: ['ai', 'upscale'], enabled: () => mediaOp('upscale') && live().singleImageSelected, run: () => ctx.onAiUpscale(4) },
      { id: 'ai-inpaint', label: 'Inpaint…', menu: 'tools', group: 'ai', keywords: ['ai', 'inpaint'], enabled: () => mediaOp('inpaint') && live().singleImageSelected, run: ctx.onAiInpaint },
      { id: 'ai-outpaint', label: 'Expand Image (AI)…', menu: 'tools', group: 'ai', keywords: ['ai', 'outpaint', 'expand', 'extend', 'canvas'], enabled: () => mediaOp('outpaint') && live().singleImageSelected, run: ctx.onAiOutpaint },
      { id: 'ai-detect-subject', label: 'Auto-detect Subject', menu: 'tools', group: 'ai2', keywords: ['ai', 'subject', 'focal'], enabled: () => ctx.aiActive && live().singleImageSelected, run: ctx.onAiDetectSubject },
      { id: 'replace-image', label: 'Replace Image…', menu: 'tools', group: 'ai2', keywords: ['replace', 'image'], enabled: () => live().singleImageSelected, run: ctx.onOpenMedia },

      // ---------------- Workspace ----------------
      { id: 'win-layers', label: 'Layers', menu: 'tools', submenu: 'Workspace', group: 'workspace', keywords: ['layers', 'panel'], run: () => ctx.onTogglePanel('layers') },
      { id: 'win-history', label: 'History', menu: 'tools', submenu: 'Workspace', group: 'workspace', keywords: ['history', 'undo', 'states'], run: () => ctx.onTogglePanel('history') },
      { id: 'win-versions', label: 'Versions', menu: 'tools', submenu: 'Workspace', group: 'workspace', keywords: ['versions', 'history', 'restore', 'snapshot'], enabled: () => !!store.getState().designId, run: () => ctx.onTogglePanel('versions') },
      { id: 'win-template', label: 'Template Fields', menu: 'tools', submenu: 'Workspace', group: 'workspace', keywords: ['template', 'slots', 'fields'], run: () => ctx.onTogglePanel('template') },
      { id: 'win-brand', label: 'Brand', menu: 'tools', submenu: 'Workspace', group: 'workspace', keywords: ['brand', 'panel'], run: () => ctx.onTogglePanel('brand') },
      { id: 'win-inspector', label: 'Properties / Inspector', menu: 'tools', submenu: 'Workspace', group: 'workspace', keywords: ['inspector', 'properties'], run: ctx.onToggleInspector },
      ...(ctx.aiActive ? [{ id: 'win-ai', label: 'AI', menu: 'tools' as const, submenu: 'Workspace', group: 'workspace', keywords: ['ai', 'panel'], run: () => ctx.onTogglePanel('ai') }] : []),
      { id: 'win-icons', label: 'Icons', menu: 'tools', submenu: 'Workspace', group: 'workspace2', keywords: ['icons'], run: () => ctx.onTogglePanel('icons') },
      ...(ctx.canShare ? [{ id: 'win-share', label: () => (ctx.collabEnabled ? 'Stop Sharing' : 'Share / Collaborate'), menu: 'tools' as const, submenu: 'Workspace', group: 'workspace2', keywords: ['share', 'collaborate'], checked: () => ctx.collabEnabled, run: ctx.onToggleShare }] : []),

      // ---------------- Help ----------------
      { id: 'help-shortcuts', label: 'Keyboard Shortcuts', menu: 'help', shortcut: '?', keywords: ['shortcuts', 'keys', 'help'], run: ctx.onShortcuts },
      { id: 'help-docs', label: 'Designer Documentation', menu: 'help', group: 'docs', keywords: ['docs', 'documentation', 'guide', 'manual', 'help'], run: () => { window.open(DESIGNER_DOCS_URL, '_blank', 'noopener,noreferrer'); } },
    ];

    return a.map((action) => ({
      ...action,
      run: () => {
        const state = store.getState();
        if (state.isPreviewing || state.previewPatches) {
          flushSync(() => state.clearElementPreview());
        }
        action.run();
      },
    }));
  }, [store, ctx]);
};
