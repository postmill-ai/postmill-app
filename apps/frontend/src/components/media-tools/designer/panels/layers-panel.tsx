'use client';

import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import type { DesignerElement, DesignerOutput } from '../designer.store';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import {
  buildLayerTree,
  flattenForDisplay,
  descendantIds,
  isEffectivelyHidden,
  isEffectivelyLocked,
  type LayerNode,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import { layerThumbnail } from './layer-thumbnail';
import { layerDisplayName } from './layer-presentation';
import { SmartFilterList } from './smart-filter-list';
import {
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  UnlockIcon,
  DeleteLayerIcon,
  ArtboardToolIcon,
  BrushToolIcon,
  FillAdjustmentIcon,
  ImageLayerIcon,
  LayerMaskIcon,
  NewGroupIcon,
  PaintBucketIcon,
  PathSelectIcon,
  PenToolIcon,
  ShapeCustomIcon,
  ShapeEllipseIcon,
  ShapeRectIcon,
  ShapeStarIcon,
  TypeHorizontalIcon,
} from '@postmill-ai/frontend/components/ui/icons/designer-tools';

interface LayersPanelProps {
  store: ReturnType<typeof import('../designer.store').createDesignerStore>;
  onClose?: () => void;
}

const TYPE_ICONS: Record<string, FC<{ size?: number }>> = {
  text: TypeHorizontalIcon,
  image: ImageLayerIcon,
  shape: ShapeCustomIcon,
  icon: ShapeStarIcon,
  path: PenToolIcon,
  raster: BrushToolIcon,
  group: NewGroupIcon,
  fill: PaintBucketIcon,
  adjustment: FillAdjustmentIcon,
  symbol: ArtboardToolIcon,
};

const LayerTypeFallback: FC<{ element: DesignerElement; mask?: boolean }> = ({ element, mask }) => {
  const ShapeIcon = element.shape === 'rect'
    ? ShapeRectIcon
    : element.shape === 'ellipse'
      ? ShapeEllipseIcon
      : undefined;
  const Icon = mask ? LayerMaskIcon : ShapeIcon || TYPE_ICONS[element.type] || PathSelectIcon;
  return <Icon size={17} />;
};

const ThumbnailImage: FC<{ src: string; element: DesignerElement; mask?: boolean }> = ({ src, element, mask }) => {
  const [failed, setFailed] = useState(false);
  if (failed) return <LayerTypeFallback element={element} mask={mask} />;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      role="presentation"
      onError={() => setFailed(true)}
      className="max-h-full max-w-full object-contain"
    />
  );
};

export const BLEND_LABELS: Record<string, string> = {
  'normal': 'Normal', 'multiply': 'Multiply', 'screen': 'Screen',
  'overlay': 'Overlay', 'darken': 'Darken', 'lighten': 'Lighten',
  'color-dodge': 'Color Dodge', 'color-burn': 'Color Burn',
  'hard-light': 'Hard Light', 'soft-light': 'Soft Light',
  'difference': 'Difference', 'exclusion': 'Exclusion',
  'hue': 'Hue', 'saturation': 'Saturation', 'color': 'Color',
  'luminosity': 'Luminosity', 'dissolve': 'Dissolve',
  'linear-burn': 'Linear Burn', 'linear-dodge': 'Linear Dodge',
  'vivid-light': 'Vivid Light', 'linear-light': 'Linear Light',
  'pin-light': 'Pin Light', 'hard-mix': 'Hard Mix',
  'subtract': 'Subtract', 'divide': 'Divide',
  'darker-color': 'Darker Color', 'lighter-color': 'Lighter Color',
};

/** i18n key for a blend mode option label (e.g. `designer_blend_color_dodge`). */
export const blendLabelKey = (mode: string) => `designer_blend_${mode.replace(/-/g, '_')}`;

/**
 * Photoshop-style layers panel.
 *
 * Reads the tree from the flat `children` array via `parentId` (see
 * `layer-tree`), so groups nest and collapse while every other part of the app
 * keeps seeing one flat list.
 */
export const LayersPanel: FC<LayersPanelProps> = ({ store, onClose }) => {
  const t = useT();
  const currentOutput = store((s) => s.currentOutput);
  const output = store(
    (s) => s.doc.outputs[s.currentOutput] as DesignerOutput | undefined
  );
  const currentPage = store((s) => s.currentPage);
  const elements = useMemo(() => (output ? pageChildren(output, currentPage) : []), [output, currentPage]);
  const selectedIds = store((s) => s.selectedIds);

  const [localEditingId, setLocalEditingId] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const lastClickedId = useRef<string | null>(null);

  const tree = useMemo(() => buildLayerTree(elements), [elements]);

  /** Visible rows, top-first, hiding the contents of collapsed groups. */
  const rows = useMemo(() => {
    const collapsed = new Set(
      elements.filter((e) => e.type === 'group' && e.collapsed).map((e) => e.id)
    );
    const insideCollapsed = new Set<string>();
    for (const id of collapsed) {
      descendantIds(elements, id).forEach((d) => insideCollapsed.add(d));
    }
    return flattenForDisplay(tree).filter((n) => !insideCollapsed.has(n.element.id));
  }, [tree, elements]);

  const select = useCallback(
    (id: string, e: React.MouseEvent) => {
      const state = store.getState();
      if (e.shiftKey && lastClickedId.current) {
        // Range select across the VISIBLE rows, which is what the user sees.
        const order = rows.map((r) => r.element.id);
        const a = order.indexOf(lastClickedId.current);
        const b = order.indexOf(id);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          state.setSelectedIds(order.slice(lo, hi + 1));
          return;
        }
      }
      if (e.metaKey || e.ctrlKey) {
        const next = new Set(state.selectedIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        state.setSelectedIds(Array.from(next));
        lastClickedId.current = id;
        return;
      }
      // Alt-click toggles the clipping mask, matching Photoshop.
      if (e.altKey) {
        state.toggleClipped([id]);
        return;
      }
      state.setSelectedIds([id]);
      lastClickedId.current = id;
    },
    [store, rows]
  );

  // Layer ▸ Rename Layer names its target in the store; the inline editor lives
  // here. Derived rather than copied into state so opening it never costs a
  // second render pass.
  const renamingId = store((s) => s.renamingId);
  const maskTargetId = store((s) => s.maskTargetId);
  const editingId =
    localEditingId ?? (elements.some((e) => e.id === renamingId) ? renamingId : null);
  useEffect(() => {
    if (editingId) nameInputRef.current?.focus();
  }, [editingId]);

  const stopRename = useCallback(() => {
    setLocalEditingId(null);
    if (store.getState().renamingId) store.getState().requestRename(null);
  }, [store]);

  const commitRename = useCallback(() => {
    if (!editingId) return;
    // Uncontrolled input: the draft lives in the DOM, so the editor can open
    // from either route without an effect seeding a draft-name state.
    const trimmed = (nameInputRef.current?.value || '').trim();
    const editingElement = elements.find((element) => element.id === editingId);
    if (output?.frozen || (editingElement && isEffectivelyLocked(elements, editingElement))) {
      stopRename();
      return;
    }
    const nextName = trimmed || undefined;
    if ((editingElement?.name ?? undefined) === nextName) {
      stopRename();
      return;
    }
    const updated = store.getState().updateElement(editingId, { name: nextName });
    if (updated) store.getState().pushHistory();
    stopRename();
  }, [editingId, elements, output?.frozen, store, stopRename]);

  /**
   * Drop the dragged rows at a visible row boundary.
   *
   * The panel is top-first while `children` is bottom-first, so the display
   * index has to be inverted before it means anything to the document.
   */
  const handleDrop = useCallback(
    (displayIndex: number) => {
      if (!dragId || output?.frozen) return;
      const target = rows[displayIndex];
      const ids = selectedIds.includes(dragId) ? selectedIds : [dragId];
      const moving = ids.map((id) => elements.find((element) => element.id === id));
      if (moving.some((element) => !element || isEffectivelyLocked(elements, element))) return;
      if (target && isEffectivelyLocked(elements, target.element)) return;
      // Drop INTO a collapsed/expanded group when landing on its row.
      const parentId =
        target?.element.type === 'group' ? target.element.id : target?.element.parentId;
      const docIndex = target
        ? elements.findIndex((e) => e.id === target.element.id)
        : elements.length;
      store.getState().moveLayersTo(ids, Math.max(0, docIndex), parentId);
      setDragId(null);
      setDropIndex(null);
    },
    [dragId, rows, selectedIds, elements, output?.frozen, store]
  );

  if (!rows.length) {
    return (
      <div className="text-[12px] text-newTableText text-center py-6">
        {t('layers_panel_empty', 'No layers on this output')}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div
        className="flex flex-col"
        role="listbox"
        aria-multiselectable="true"
        aria-label={t('layers_panel_layers', 'Layers')}
        // A listbox must be focusable so Escape reaches it without first
        // clicking a row.
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && onClose) {
            e.preventDefault();
            onClose();
          }
        }}
      >
        {rows.map((node, i) => {
          const el = node.element;
          const isSelected = selectedIds.includes(el.id);
          const isGroup = el.type === 'group';
          const thumb = layerThumbnail(el, output);
          const thumbSrc = thumb || ((el.type === 'image' || el.type === 'raster') ? el.src : undefined);
          const dimmed = isEffectivelyHidden(elements, el) && !el.hidden;
          const locked = isEffectivelyLocked(elements, el);
          const inheritedLock = locked && !el.locked;
          const outputFrozen = output?.frozen === true;
          const canEdit = !locked && !outputFrozen;
          const label = layerDisplayName(elements, el);
          const groupItemCount = isGroup
            ? descendantIds(elements, el.id).filter((id) => elements.find((element) => element.id === id)?.type !== 'group').length
            : 0;
          const lockedDescendant = isGroup && descendantIds(elements, el.id).some((id) => {
            const descendant = elements.find((element) => element.id === id);
            return descendant && isEffectivelyLocked(elements, descendant);
          });
          const frozenHint = t('designer_layers_frozen_hint', 'Unfreeze this format to edit its layers.');
          const lockedHint = inheritedLock
            ? t('designer_locked_by_group', 'Locked by a parent group. Unlock that group to edit this layer.')
            : t('designer_locked_layer_hint', 'Unlock this layer to edit it.');
          const deleteReason = outputFrozen
            ? frozenHint
            : lockedDescendant
              ? t('designer_layers_locked_group_hint', 'Unlock every layer in this group before deleting it.')
              : locked
                ? lockedHint
                : undefined;
          const maskHint = el.maskEnabled === false
            ? t('designer_mask_disabled', 'Mask disabled — shift-click to enable')
            : t('designer_paint_mask', 'Paint the mask — shift-click to disable');

          return (
            <React.Fragment key={el.id}>
            <div
              data-layer-row
              data-element-id={el.id}
              data-locked={locked || undefined}
              role="option"
              aria-selected={isSelected}
              tabIndex={0}
              draggable={canEdit}
              onDragStart={() => {
                if (canEdit) setDragId(el.id);
              }}
              onDragOver={(e) => {
                if (!canEdit) return;
                e.preventDefault();
                setDropIndex(i);
              }}
              onDrop={(e) => {
                if (!canEdit) return;
                e.preventDefault();
                handleDrop(i);
              }}
              onDragEnd={() => {
                setDragId(null);
                setDropIndex(null);
              }}
              onClick={(e) => select(el.id, e)}
              onDoubleClick={() => {
                if (canEdit) setLocalEditingId(el.id);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canEdit) {
                  e.preventDefault();
                  setLocalEditingId(el.id);
                }
              }}
              style={{ paddingInlineStart: 4 + node.depth * 12 }}
              className={`group flex min-h-[38px] items-center gap-1.5 border pe-1.5 py-1 rounded-md text-[12px] cursor-default transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent ${
                isSelected
                  ? 'bg-designerAccent/25 text-textColor'
                  : locked
                    ? 'bg-studioBorder/30 text-textColor'
                    : 'hover:bg-studioBorder/25 text-textColor/85'
              } ${dropIndex === i && dragId
                ? 'border-t-2 border-designerAccent'
                : isSelected && isGroup
                  ? 'border-dashed border-designerAccent'
                  : 'border-transparent'
              } ${dimmed ? 'opacity-40' : ''}`}
            >
              {isGroup ? (
                <button
                  type="button"
                  data-row-action
                  aria-label={el.collapsed ? t('expand', 'Expand') : t('collapse', 'Collapse')}
                  onClick={(e) => {
                    e.stopPropagation();
                    store.getState().toggleGroupCollapsed(el.id);
                  }}
                  className="flex h-6 w-4 shrink-0 items-center justify-center text-[10px] text-textColor/65 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
                >
                  {el.collapsed ? '▶' : '▼'}
                </button>
              ) : (
                <span className="w-4 shrink-0" />
              )}

              {el.clipped && (
                <span
                  className="shrink-0 text-[11px] text-textColor/55"
                  data-tooltip-id="tooltip"
                  data-tooltip-content={t('clipped', 'Clipped')}
                >
                  ↳
                </span>
              )}

              {el.maskSrc && (
                <button
                  type="button"
                  data-row-action
                  aria-label={t('designer_named_layer_mask', '{{name}} mask', { name: label, interpolation: { escapeValue: false } })}
                  aria-pressed={maskTargetId === el.id}
                  aria-disabled={!canEdit}
                  data-tooltip-id="tooltip"
                  data-tooltip-content={!canEdit ? (outputFrozen ? frozenHint : lockedHint) : maskHint}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!canEdit) return;
                    const state = store.getState();
                    if (e.shiftKey) {
                      state.updateElement(el.id, { maskEnabled: el.maskEnabled === false });
                      state.pushHistory();
                      return;
                    }
                    state.setMaskTarget(maskTargetId === el.id ? null : el.id);
                  }}
                  className={`w-8 h-8 shrink-0 rounded border overflow-hidden flex items-center justify-center bg-newBgColor focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent aria-disabled:opacity-40 ${
                    maskTargetId === el.id
                      ? 'border-designerAccent ring-2 ring-designerAccent'
                      : 'border-studioBorder'
                  } ${el.maskEnabled === false ? 'opacity-40' : ''}`}
                >
                  <ThumbnailImage key={el.maskSrc} src={el.maskSrc} element={el} mask />
                </button>
              )}

              <span aria-hidden="true" className={`w-8 h-8 shrink-0 rounded border overflow-hidden flex items-center justify-center text-[11px] text-textColor/60 bg-newBgColor ${
                el.maskSrc && maskTargetId !== el.id
                  ? 'border-designerAccent ring-2 ring-designerAccent'
                  : 'border-studioBorder'
              }`}>
                {thumbSrc ? (
                  <ThumbnailImage key={thumbSrc} src={thumbSrc} element={el} />
                ) : (
                  <LayerTypeFallback element={el} />
                )}
              </span>

              {editingId === el.id ? (
                <input
                  ref={nameInputRef}
                  key={el.id}
                  defaultValue={el.name || label}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter') commitRename();
                    if (e.key === 'Escape') stopRename();
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className="h-[24px] min-w-0 flex-1 rounded-sm border border-designerAccent bg-newBgColor px-1 text-[12px] text-textColor outline-hidden"
                />
              ) : (
                <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className="truncate"
                      data-tooltip-id="tooltip"
                      data-tooltip-content={label}
                    >
                      {label}
                    </span>
                    {locked && (
                      <span className="shrink-0 rounded-sm bg-studioBorder/45 px-1.5 py-0.5 text-[9px] font-medium text-textColor/70">
                        {t('locked', 'Locked')}
                      </span>
                    )}
                  </span>
                  {isGroup && (
                    <span className="text-[9px] text-newTableText">
                      {t('designer_group_items', '{{count}} items', { count: groupItemCount })}
                    </span>
                  )}
                </span>
              )}

              {el.styles?.some((style) => style.enabled !== false) && (
                <span
                  className="shrink-0 text-[10px] text-newTableText"
                  data-tooltip-id="tooltip"
                  data-tooltip-content={t('layer_effects', 'Effects')}
                >
                  fx
                </span>
              )}
              {currentPage === 0 && el.originId && (
                <span
                  className="shrink-0 text-[10px] text-textColor/45"
                  data-tooltip-id="tooltip"
                  data-tooltip-content={t('linked', 'Linked')}
                >
                  🔗
                </span>
              )}

              <button
                type="button"
                data-row-action
                aria-label={el.hidden ? t('show_layer', 'Show layer') : t('hide_layer', 'Hide layer')}
                aria-disabled={outputFrozen}
                data-tooltip-id="tooltip"
                data-tooltip-content={outputFrozen ? frozenHint : el.hidden ? t('show_layer', 'Show layer') : t('hide_layer', 'Hide layer')}
                onClick={(e) => {
                  e.stopPropagation();
                  if (outputFrozen) return;
                  if (store.getState().updateElement(el.id, { hidden: !el.hidden })) {
                    store.getState().pushHistory();
                  }
                }}
                className="flex h-7 w-6 shrink-0 items-center justify-center rounded-sm text-textColor/60 hover:text-textColor focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent aria-disabled:opacity-30"
              >
                {el.hidden ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
              </button>
              <button
                type="button"
                data-row-action
                aria-label={inheritedLock
                  ? t('designer_locked_by_group_short', 'Locked by parent group')
                  : el.locked
                    ? t('unlock_layer', 'Unlock layer')
                    : t('lock_layer', 'Lock layer')}
                aria-disabled={outputFrozen || inheritedLock}
                data-tooltip-id="tooltip"
                data-tooltip-content={outputFrozen ? frozenHint : inheritedLock ? lockedHint : el.locked ? t('unlock_layer', 'Unlock layer') : t('lock_layer', 'Lock layer')}
                onClick={(e) => {
                  e.stopPropagation();
                  if (outputFrozen || inheritedLock) return;
                  if (store.getState().updateElement(el.id, { locked: !el.locked })) {
                    store.getState().pushHistory();
                  }
                }}
                className={`flex h-7 w-6 shrink-0 items-center justify-center rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent aria-disabled:cursor-not-allowed ${
                  locked ? 'bg-studioBorder/45 text-textColor' : 'text-textColor/45 hover:text-textColor'
                }`}
              >
                {locked ? <LockIcon size={17} /> : <UnlockIcon size={15} />}
              </button>
              <button
                type="button"
                data-row-action
                aria-label={t('designer_delete_named_layer', 'Delete {{name}}', { name: label, interpolation: { escapeValue: false } })}
                aria-disabled={!!deleteReason}
                data-tooltip-id="tooltip"
                data-tooltip-content={deleteReason || t('designer_delete_named_layer', 'Delete {{name}}', { name: label, interpolation: { escapeValue: false } })}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!deleteReason) store.getState().removeElement(el.id);
                }}
                className="flex h-7 w-6 shrink-0 items-center justify-center rounded-sm text-dangerText/70 hover:bg-dangerText/10 hover:text-dangerText focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-dangerText aria-disabled:cursor-not-allowed aria-disabled:opacity-25"
              >
                <DeleteLayerIcon size={16} />
              </button>
            </div>

            <fieldset disabled={!canEdit} className="contents">
              <SmartFilterList
                stack={el.smartFilters}
                depth={node.depth}
                onChange={(next) => {
                  if (store.getState().updateElement(el.id, { smartFilters: next })) {
                    store.getState().pushHistory();
                  }
                }}
              />
            </fieldset>
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
};
