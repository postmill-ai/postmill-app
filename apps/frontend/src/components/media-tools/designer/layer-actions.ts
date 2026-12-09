import type { DesignerAction } from './actions';
import type { DesignerElement, DesignerLayerStyle, VideoTrack } from './designer.store';
import type { BooleanOp } from '@postmill-ai/nestjs-libraries/media/designer-doc/path-boolean';
import { offsetElement, pathfinderMany, roundElementCorners } from './pathfinder';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import {
  expandSymbolInstance,
  type SlotDefinition,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/symbols';

/** The three things a template slot can be. */
const SLOT_KINDS: SlotDefinition['kind'][] = ['text', 'image', 'color'];
import { defaultAdjustmentValues } from '@postmill-ai/nestjs-libraries/media/designer-doc/pixel-ops';
import {
  ADJUSTMENT_DESCRIPTORS,
  IDENTITY_CURVE,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/adjustment-descriptors';

type StoreApi = ReturnType<typeof import('./designer.store').createDesignerStore>;

/**
 * The Layer menu — Photoshop's, minus the items with no home in this app.
 *
 * Split out of `actions.ts` because it is by far the largest menu (three levels
 * deep, ~45 entries) and would otherwise bury the other nine.
 */

/** Copy buffer for Copy/Paste Layer Style. Editor state, not document state. */
let styleClipboard: DesignerLayerStyle[] | null = null;

/** Pathfinder combines two or more unlocked outlines in selection order. */
export const combinableElements = (els: DesignerElement[]): DesignerElement[] =>
  els.filter(
    (e) => (e.type === 'shape' || e.type === 'path' || e.type === 'icon') && !e.locked
  );

export const PATHFINDER_OPS: { op: BooleanOp; label: string }[] = [
  { op: 'unite', label: 'Unite' },
  { op: 'subtract', label: 'Minus Front' },
  { op: 'intersect', label: 'Intersect' },
  { op: 'exclude', label: 'Exclude' },
  { op: 'divide', label: 'Divide' },
  { op: 'outline', label: 'Outline' },
];

/** Compute the whole operation before committing one atomic document edit. */
export const combineElements = (
  store: StoreApi,
  els: DesignerElement[],
  op: BooleanOp
): boolean => {
  const elements = combinableElements(els);
  const [subject] = elements;
  if (!subject || elements.length < 2) return false;
  const result = pathfinderMany(elements, op);
  if (!result) return false;
  const st = store.getState();
  if (st.doc.mode === 'video') return false;
  const output = st.doc.outputs[st.currentOutput];
  if (!output || !('children' in output)) return false;
  const children = pageChildren(output, st.currentPage);
  const subjectIndex = children.findIndex((element) => element.id === subject.id);
  if (subjectIndex < 0) return false;

  const consumed = new Set(elements.map((element) => element.id));
  const extras = result.extra.map((element) => ({
    ...element,
    id: genId(),
    originId: genId(),
  } as DesignerElement));
  const nextChildren = children.filter((element) => !consumed.has(element.id));
  nextChildren.splice(Math.min(subjectIndex, nextChildren.length), 0,
    { ...subject, ...result.element } as DesignerElement,
    ...extras
  );
  return st.commitActivePage(
    nextChildren,
    [subject.id, ...extras.map((element) => element.id)],
    'pathfinder'
  );
};

const STYLES: { type: DesignerLayerStyle['type']; label: string }[] = [
  { type: 'bevel-emboss', label: 'Bevel and Emboss' },
  { type: 'extrusion', label: '3D Extrusion' },
  { type: 'stroke', label: 'Stroke' },
  { type: 'inner-shadow', label: 'Inner Shadow' },
  { type: 'inner-glow', label: 'Inner Glow' },
  { type: 'satin', label: 'Satin' },
  { type: 'color-overlay', label: 'Color Overlay' },
  { type: 'gradient-overlay', label: 'Gradient Overlay' },
  { type: 'pattern-overlay', label: 'Pattern Overlay' },
  { type: 'noise', label: 'Noise' },
  { type: 'outer-glow', label: 'Outer Glow' },
  { type: 'drop-shadow', label: 'Drop Shadow' },
];

/** Sensible starting values so a newly added effect is visible, not a no-op. */
export const defaultStyle = (type: DesignerLayerStyle['type']): DesignerLayerStyle => {
  const base: DesignerLayerStyle = { type, enabled: true, opacity: 0.75 };
  switch (type) {
    case 'drop-shadow':
      return { ...base, color: '#000000', angle: 120, useGlobalLight: true, distance: 6, size: 8 };
    case 'inner-shadow':
      return { ...base, color: '#000000', angle: 120, useGlobalLight: true, distance: 4, size: 6 };
    case 'outer-glow':
      return { ...base, color: '#ffd966', size: 12, spread: 10 };
    case 'inner-glow':
      return { ...base, color: '#ffffff', size: 10, spread: 8 };
    case 'stroke':
      return { ...base, color: '#000000', size: 3, position: 'outside', opacity: 1 };
    case 'bevel-emboss':
      return { ...base, style: 'inner-bevel', depth: 100, size: 6, soften: 0, angle: 120, useGlobalLight: true, highlightColor: '#ffffff', shadowColor: '#000000' };
    case 'extrusion':
      return { ...base, color: '#000000', angle: 45, depth: 24, opacity: 0.85 };
    case 'satin':
      return { ...base, color: '#000000', angle: 19, distance: 11, size: 14, opacity: 0.5 };
    case 'color-overlay':
      return { ...base, color: '#2B5CD3', opacity: 1 };
    case 'gradient-overlay':
      return { ...base, opacity: 1, angle: 90, gradient: { type: 'linear', stops: [{ offset: 0, color: '#2B5CD3' }, { offset: 1, color: '#ffffff' }] } };
    case 'pattern-overlay':
      return { ...base, opacity: 1, pattern: { preset: 'dots', scale: 1, color: '#000000', background: '#ffffff' } };
    case 'noise':
      // Subtle by default: grain should read as texture, not as a veil.
      return { ...base, color: '#000000', opacity: 0.15, scale: 1 };
    default:
      return base;
  }
};

export const layerActions = (
  store: StoreApi,
  live: () => { selectedEls: DesignerElement[]; hasSelection: boolean; children: DesignerElement[] },
  onPathfinderFailure?: () => void
): DesignerAction[] => {
  const selected = () => store.getState().selectedIds;
  const firstSelected = (): DesignerElement | undefined => live().selectedEls[0];

  /** Add or replace a style on every selected layer. */
  const addStyle = (type: DesignerLayerStyle['type']) => {
    const st = store.getState();
    let changed = false;
    for (const el of live().selectedEls) {
      const styles = (el.styles || []).filter((s) => s.type !== type);
      changed = st.updateElement(el.id, { styles: [...styles, defaultStyle(type)] }) || changed;
    }
    if (changed) st.pushHistory();
  };

  const canCombine = () => combinableElements(live().selectedEls).length >= 2;
  const isVideoDoc = () => store.getState().doc.mode === 'video';
  const isFrozenDoc = () =>
    store.getState().doc.outputs[store.getState().currentOutput]?.frozen === true;

  /**
   * Image-only by construction: every action here writes ELEMENTS, and the
   * store's element mutators (addElement/updateElement/addLayer/toggleClipped/
   * reorder/groupSelection/…) are deliberate no-ops in a video document. In
   * video mode the menu is replaced with track operations below instead of
   * listing these as dead clicks — the timeline owns layers there.
   */
  const imageOnly = (a: DesignerAction): DesignerAction => ({
    ...a,
    enabled: () => !isVideoDoc() &&
      (a.id === 'layer-new-artboard' || a.id === 'layer-new-artboard-group' || !isFrozenDoc()) &&
      (a.enabled ? a.enabled() : true),
  });

  const actions: DesignerAction[] = [
    // ── New ▸ ───────────────────────────────────────────────────────────────
    { id: 'layer-new-layer', label: 'Layer', menu: 'layer', submenuPath: ['New'], group: 'new', keywords: ['new', 'layer', 'empty'], run: () => store.getState().addLayer('fill', { name: 'Layer', fillStyle: { type: 'solid', color: '#ffffff00' } }) },
    { id: 'layer-new-background', label: 'Background from Layer', menu: 'layer', submenuPath: ['New'], group: 'new', keywords: ['background'], enabled: () => live().hasSelection, run: () => { const st = store.getState(); st.reorder(selected(), 'back'); st.updateElements(selected(), { name: 'Background', locked: true }); } },
    { id: 'layer-new-artboard', label: 'Artboard', menu: 'layer', submenuPath: ['New'], group: 'new', keywords: ['artboard', 'format'], run: () => { const st = store.getState(); const out = st.doc.outputs[st.currentOutput]; st.addOutput({ formatId: 'custom', name: 'Artboard', width: out.width, height: out.height }); } },
    { id: 'layer-new-artboard-group', label: 'Artboard from Group', menu: 'layer', submenuPath: ['New'], group: 'new', keywords: ['artboard', 'group'], enabled: () => live().selectedEls.some((e) => e.type === 'group'), run: () => { const st = store.getState(); const out = st.doc.outputs[st.currentOutput]; st.addOutput({ formatId: 'custom', name: 'Artboard', width: out.width, height: out.height }); } },
    { id: 'layer-new-group', label: 'Group', menu: 'layer', submenuPath: ['New'], group: 'new', keywords: ['group', 'folder'], run: () => store.getState().addLayer('group') },
    { id: 'layer-new-group-from', label: 'Group from Layers', menu: 'layer', submenuPath: ['New'], group: 'new', keywords: ['group', 'folder'], enabled: () => selected().length >= 2, run: () => store.getState().groupSelection() },

    // ── Top level ───────────────────────────────────────────────────────────
    // Duplicate lives once, in Edit ▸ Duplicate (⌘J) — the canonical command.
    { id: 'layer-rename', label: 'Rename Layer', menu: 'layer', group: 'edit', keywords: ['rename', 'name'], enabled: () => selected().length === 1, run: () => { const el = firstSelected(); if (!el) return; store.getState().requestRename(el.id); } },

    // ── Layer Style ▸ ───────────────────────────────────────────────────────
    { id: 'layer-style-blending', label: 'Blending Options', menu: 'layer', submenuPath: ['Layer Style'], group: 'style-a', keywords: ['blend', 'opacity'], enabled: () => live().hasSelection, run: () => store.getState().setLayerBlend(selected(), 'normal') },
    ...STYLES.map((s) => ({
      id: `layer-style-${s.type}`,
      label: s.label,
      menu: 'layer' as const,
      submenuPath: ['Layer Style'],
      group: 'style-b',
      keywords: ['style', 'effect', s.label.toLowerCase()],
      enabled: () => live().hasSelection,
      run: () => addStyle(s.type),
    })),
    { id: 'layer-style-global-light', label: 'Global Light', menu: 'layer', submenuPath: ['Layer Style'], group: 'style-c', keywords: ['global', 'light', 'angle'], enabled: () => live().hasSelection, run: () => { const st = store.getState(); for (const el of live().selectedEls) { st.updateElement(el.id, { styles: (el.styles || []).map((s) => ({ ...s, useGlobalLight: true, angle: 120 })) }); } st.pushHistory(); } },
    { id: 'layer-style-copy', label: 'Copy Layer Style', menu: 'layer', submenuPath: ['Layer Style'], group: 'style-d', keywords: ['copy', 'style'], enabled: () => !!firstSelected()?.styles?.length, run: () => { styleClipboard = firstSelected()?.styles ? JSON.parse(JSON.stringify(firstSelected()!.styles)) : null; } },
    { id: 'layer-style-paste', label: 'Paste Layer Style', menu: 'layer', submenuPath: ['Layer Style'], group: 'style-d', keywords: ['paste', 'style'], enabled: () => !!styleClipboard && live().hasSelection, run: () => { if (!styleClipboard) return; const st = store.getState(); st.updateElements(selected(), { styles: JSON.parse(JSON.stringify(styleClipboard)) }); } },
    { id: 'layer-style-clear', label: 'Clear Layer Style', menu: 'layer', submenuPath: ['Layer Style'], group: 'style-d', keywords: ['clear', 'remove', 'style'], enabled: () => live().selectedEls.some((e) => e.styles?.length), run: () => store.getState().updateElements(selected(), { styles: undefined }) },
    { id: 'layer-style-toggle', label: 'Toggle Layer Style', menu: 'layer', submenuPath: ['Layer Style'], group: 'style-d', keywords: ['toggle', 'style'], enabled: () => live().selectedEls.some((e) => e.styles?.length), run: () => { const st = store.getState(); for (const el of live().selectedEls) { if (!el.styles?.length) continue; const allOn = el.styles.every((s) => s.enabled !== false); st.updateElement(el.id, { styles: el.styles.map((s) => ({ ...s, enabled: !allOn })) }); } st.pushHistory(); } },

    // ── New Fill Layer ▸ ────────────────────────────────────────────────────
    { id: 'layer-fill-solid', label: 'Solid Color', menu: 'layer', submenuPath: ['New Fill Layer'], group: 'fill', keywords: ['fill', 'solid', 'color'], run: () => store.getState().addLayer('fill', { name: 'Color Fill', fillStyle: { type: 'solid', color: '#2B5CD3' } }) },
    { id: 'layer-fill-gradient', label: 'Gradient', menu: 'layer', submenuPath: ['New Fill Layer'], group: 'fill', keywords: ['fill', 'gradient'], run: () => store.getState().addLayer('fill', { name: 'Gradient Fill', fillStyle: { type: 'gradient', gradient: { type: 'linear', angle: 90, stops: [{ offset: 0, color: '#2B5CD3' }, { offset: 1, color: '#FFFFFF' }] } } }) },
    { id: 'layer-fill-pattern', label: 'Pattern', menu: 'layer', submenuPath: ['New Fill Layer'], group: 'fill', keywords: ['fill', 'pattern'], run: () => store.getState().addLayer('fill', { name: 'Pattern Fill', fillStyle: { type: 'pattern', pattern: { preset: 'dots', scale: 1, color: '#000000', background: '#ffffff' } } }) },

    // ── New Adjustment Layer ▸ ──────────────────────────────────────────────
    // Labels, defaults and the starting ramp all come from the descriptor table
    // the inspector renders from, so a new layer is born with settings the
    // inspector can actually edit.
    ...ADJUSTMENT_DESCRIPTORS.map((a) => ({
      id: `layer-adj-${a.type}`,
      label: a.label,
      menu: 'layer' as const,
      submenuPath: ['New Adjustment Layer'],
      group: 'adjust',
      keywords: ['adjustment', a.label.toLowerCase()],
      run: () =>
        store.getState().addLayer('adjustment', {
          name: a.label,
          adjustment: {
            type: a.type,
            values: defaultAdjustmentValues(a.type),
            ...(a.gradient ? { gradient: JSON.parse(JSON.stringify(a.gradient)) } : {}),
            ...(a.color ? { color: a.color } : {}),
            ...(a.curves ? { curves: { rgb: IDENTITY_CURVE.map((p) => ({ ...p })) } } : {}),
          },
        }),
    })),

    // ── Symbols & template slots ────────────────────────────────────────────
    { id: 'symbol-create', label: 'Create Symbol', menu: 'layer', submenuPath: ['Symbol'], group: 'symbol', keywords: ['symbol', 'component', 'reusable'], enabled: () => live().hasSelection, run: () => store.getState().createSymbol(firstSelected()?.name || 'Symbol') },
    { id: 'symbol-edit', label: 'Edit Symbol Definition', menu: 'layer', submenuPath: ['Symbol'], group: 'symbol', keywords: ['symbol', 'edit', 'definition'], enabled: () => firstSelected()?.type === 'symbol', run: () => { const el = firstSelected(); const st = store.getState(); const def = (st.doc.symbols || []).find((s) => s.id === el?.symbolId); if (!el || !def) return; // Editing means unpacking the definition onto the canvas; committing it
      // back is `updateSymbolDefinition`, which every instance then follows.
      def.children.forEach((child) => st.addElement({ ...child, id: '', x: el.x + child.x, y: el.y + child.y }, undefined, { notify: false })); } },
    { id: 'symbol-detach', label: 'Detach from Symbol', menu: 'layer', submenuPath: ['Symbol'], group: 'symbol', keywords: ['symbol', 'detach', 'expand'], enabled: () => firstSelected()?.type === 'symbol', run: () => { const el = firstSelected(); const st = store.getState(); const def = (st.doc.symbols || []).find((s) => s.id === el?.symbolId); if (!el || !def) return; expandSymbolInstance(el, def).forEach((child) => st.addElement({ ...child, id: '', locked: false }, undefined, { notify: false, scope: 'current' })); st.removeElement(el.id, { includeLocked: true, notify: false, scope: 'current' }); st.pushHistory('detach_symbol'); } },

    ...SLOT_KINDS.map((kind) => ({
      id: `slot-${kind}`,
      label: `Mark as ${kind[0].toUpperCase()}${kind.slice(1)} Slot`,
      menu: 'layer' as const,
      submenuPath: ['Template Slot'],
      group: 'slot',
      keywords: ['slot', 'template', 'placeholder', kind],
      enabled: () => !!firstSelected(),
      run: () => {
        const el = firstSelected();
        if (!el) return;
        store.getState().updateElement(el.id, {
          slot: { name: el.name || el.text?.slice(0, 24) || 'Field', kind },
        });
        store.getState().pushHistory('mark_slot');
      },
    })),
    { id: 'slot-clear', label: 'Clear Template Slot', menu: 'layer', submenuPath: ['Template Slot'], group: 'slot', keywords: ['slot', 'clear'], enabled: () => !!firstSelected()?.slot, run: () => { const el = firstSelected(); if (!el) return; store.getState().updateElement(el.id, { slot: undefined }); store.getState().pushHistory('clear_slot'); } },

    // ── Group / visibility / lock ───────────────────────────────────────────
    { id: 'group', label: 'Group Layers', menu: 'layer', group: 'group', shortcut: '⌘G', keywords: ['group'], enabled: () => selected().length >= 1, run: () => store.getState().groupSelection() },
    { id: 'ungroup', label: 'Ungroup Layers', menu: 'layer', group: 'group', shortcut: '⇧⌘G', keywords: ['ungroup'], enabled: () => live().selectedEls.some((e) => e.type === 'group' || e.parentId), run: () => store.getState().ungroupSelection() },
    { id: 'layer-hide', label: () => { const els = live().selectedEls; return els.length > 0 && els.every((e) => e.hidden) ? 'Show Layers' : 'Hide Layers'; }, menu: 'layer', group: 'visibility', keywords: ['hide', 'show', 'visibility'], enabled: () => live().hasSelection, run: () => { const st = store.getState(); const els = live().selectedEls; const allHidden = els.length > 0 && els.every((e) => e.hidden); st.updateElements(selected(), { hidden: !allHidden }); } },
    { id: 'lock-toggle', label: () => { const els = live().selectedEls; return els.length > 0 && els.every((e) => e.locked) ? 'Unlock Layers' : 'Lock Layers'; }, menu: 'layer', group: 'visibility', keywords: ['lock', 'unlock'], enabled: () => live().hasSelection, run: () => { const st = store.getState(); const els = live().selectedEls; const allLocked = els.length > 0 && els.every((e) => e.locked); st.updateElements(selected(), { locked: !allLocked }); } },
    ...PATHFINDER_OPS.map((p) => ({
      id: `pathfinder-${p.op}`,
      label: p.label,
      menu: 'layer' as const,
      submenuPath: ['Pathfinder'],
      group: 'pathfinder',
      keywords: ['pathfinder', 'boolean', p.op],
      enabled: () => canCombine(),
      run: () => {
        if (!combineElements(store, live().selectedEls, p.op)) onPathfinderFailure?.();
      },
    })),
    { id: 'layer-offset-path', label: 'Offset Path…', menu: 'layer', submenuPath: ['Path'], group: 'path', keywords: ['offset', 'path', 'outline'], enabled: () => !!firstSelected() && combinableElements(live().selectedEls).length === 1, run: () => { const el = firstSelected(); if (!el) return; const patch = offsetElement(el, 8); if (!patch) return; store.getState().updateElement(el.id, patch); store.getState().pushHistory(); } },
    { id: 'layer-round-corners', label: 'Round Corners', menu: 'layer', submenuPath: ['Path'], group: 'path', keywords: ['round', 'corners', 'live corners'], enabled: () => !!firstSelected() && combinableElements(live().selectedEls).length === 1, run: () => { const el = firstSelected(); if (!el) return; const patch = roundElementCorners(el, 12); if (!patch) return; store.getState().updateElement(el.id, patch); store.getState().pushHistory(); } },

    { id: 'layer-clip', label: 'Create Clipping Mask', menu: 'layer', group: 'visibility', shortcut: '⌥⌘G', keywords: ['clip', 'clipping', 'mask'], enabled: () => live().hasSelection, run: () => store.getState().toggleClipped(selected()) },
  ];

  // In a video document "layers" are timeline tracks and clips, and every
  // element action above is a store no-op there — so instead of rendering ~45
  // honestly-but-uselessly disabled items, the menu becomes the track
  // operations the timeline's own + Track menu offers, plus the one surviving
  // element-era item: New ▸ Artboard calls addOutput, which has a real
  // video-mode branch (designer.store.ts) cloning the timeline onto a new
  // format.
  if (isVideoDoc()) {
    const newArtboard = actions.find((a) => a.id === 'layer-new-artboard');
    const trackTypes: { type: VideoTrack['type']; label: string }[] = [
      { type: 'video', label: 'Video Track' },
      { type: 'image', label: 'Image Track' },
      { type: 'text', label: 'Text Track' },
      { type: 'audio', label: 'Audio Track' },
      { type: 'caption', label: 'Caption Track' },
      { type: 'sticker', label: 'Sticker Track' },
    ];
    return [
      ...(newArtboard ? [newArtboard] : []),
      {
        id: 'group',
        label: 'Group Clips',
        menu: 'layer' as const,
        group: 'group',
        shortcut: '⌘G',
        keywords: ['group', 'clips'],
        enabled: () => store.getState().selectedClips.length >= 1,
        run: () => store.getState().groupSelection(),
      },
      {
        id: 'ungroup',
        label: 'Ungroup Clips',
        menu: 'layer' as const,
        group: 'group',
        shortcut: '⇧⌘G',
        keywords: ['ungroup', 'clips'],
        enabled: () => {
          const st = store.getState();
          const output = st.doc.outputs[st.currentOutput];
          return 'tracks' in output && st.selectedClips.some((ref) =>
            output.tracks
              .find((track) => track.id === ref.trackId)
              ?.clips.some((clip) => clip.id === ref.clipId && !!clip.groupId)
          );
        },
        run: () => store.getState().ungroupSelection(),
      },
      ...trackTypes.map((tt) => ({
        id: `layer-new-track-${tt.type}`,
        label: tt.label,
        menu: 'layer' as const,
        submenuPath: ['New Track'],
        group: 'track',
        keywords: ['track', 'timeline', tt.type],
        run: () => {
          const st = store.getState();
          st.addTrack(st.currentOutput, tt.type);
        },
      })),
    ];
  }

  // Image mode: every action is live (subject to its own `enabled`), and New ▸
  // Artboard works in both modes — it is returned ungated in the video branch.
  return actions.map(imageOnly);
};
