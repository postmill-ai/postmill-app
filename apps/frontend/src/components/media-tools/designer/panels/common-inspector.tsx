'use client';

import React, { FC, useState } from 'react';
import { Slider, SegmentedControl, Stepper } from '../controls';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import type { DesignerBlendMode, DesignerElement } from '../designer.store';
import { SELECTABLE_BLEND_MODES } from '@postmill-ai/nestjs-libraries/media/designer-doc/pixel-ops';
import { BLEND_LABELS } from './layers-panel';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import {
  groupBounds,
  groupGeometryPatches,
  isEffectivelyLocked,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import { InspectorSection, InspectorTabGroup, type InspectorTabKey } from './inspector-tabs';
import { alignBox, alignmentFrame, distribute } from '@postmill-ai/nestjs-libraries/media/designer-doc/align-distribute';
import { selectionGeometryTargets, selectionTargetGeometryPatches, type SelectionGeometryTarget } from '../group-selection';

interface CommonInspectorProps {
  selected: DesignerElement[];
  ids: string[];
  store: any;
  tab?: InspectorTabKey;
  /** Which category tab hosts opacity/blend — Effects for text, Adjust for adjustment layers. */
  styleTab?: InspectorTabKey;
}

const ALIGN_CENTER = 'center' as const;

export const CommonInspector: FC<CommonInspectorProps> = ({
  selected,
  ids,
  store,
  tab,
  styleTab = 'style',
}) => {
  const t = useT();
  const updateElement = store((s: any) => s.updateElement);
  const updateElements = store((s: any) => s.updateElements);
  const updateElementsSilent = store((s: any) => s.updateElementsSilent);
  const updateElementsEphemeral = store((s: any) => s.updateElementsEphemeral);
  const setLayerBlend = store((s: any) => s.setLayerBlend);
  const reorder = store((s: any) => s.reorder);
  const pushHistory = store((s: any) => s.pushHistory);
  const currentOutput = store((s: any) => s.currentOutput);
  const currentPage = store((s: any) => s.currentPage);
  const doc = store((s: any) => s.doc);

  const output = doc.outputs[currentOutput];
  const primary = selected[0];
  const activeChildren = pageChildren(output, currentPage);
  const isSingleGroup = selected.length === 1 && primary.type === 'group';
  const derivedBounds = isSingleGroup ? groupBounds(activeChildren, primary.id) : null;
  const geometryPrimary = derivedBounds ? { ...primary, ...derivedBounds } : primary;
  const canvasW = output.width;
  const canvasH = output.height;

  const [aspectLocked, setAspectLocked] = useState(false);
  const aspectRatio =
    geometryPrimary.naturalWidth && geometryPrimary.naturalHeight
      ? geometryPrimary.naturalWidth / geometryPrimary.naturalHeight
      : geometryPrimary.width / (geometryPrimary.height || 1);

  const set = (u: Partial<DesignerElement>) => updateElements(ids, u);
  const setGeometry = (u: Partial<DesignerElement>) => {
    if (!isSingleGroup) return updateElementsSilent(ids, u);
    return updateElementsEphemeral(groupGeometryPatches(activeChildren, primary.id, u));
  };

  const handleWidthChange = (n: number) => {
    if (aspectLocked) {
      const h = Math.round(n / aspectRatio);
      setGeometry({ width: n, height: h });
    } else {
      setGeometry({ width: n });
    }
  };

  const handleHeightChange = (n: number) => {
    if (aspectLocked) {
      const w = Math.round(n * aspectRatio);
      setGeometry({ width: w, height: n });
    } else {
      setGeometry({ height: n });
    }
  };

  const isMulti = selected.length > 1;
  const geometryTargets = selectionGeometryTargets(activeChildren, ids);
  const updateGeometryTarget = (target: SelectionGeometryTarget, updates: Partial<DesignerElement>) => {
    const patches = selectionTargetGeometryPatches(activeChildren, target, updates);
    for (const patch of patches) updateElement(patch.id, patch.updates);
  };

  const distributeGeometryTarget = (target: SelectionGeometryTarget, updates: Partial<DesignerElement>) => {
    const patches = selectionTargetGeometryPatches(activeChildren, target, updates);
    let updated = false;
    for (const patch of patches) {
      const el = activeChildren.find((candidate) => candidate.id === patch.id);
      if (
        el &&
        Object.entries(patch.updates).every(
          ([key, value]) => (el as unknown as Record<string, unknown>)[key] === value
        )
      ) {
        continue;
      }
      updated = updateElement(patch.id, patch.updates) || updated;
    }
    return updated;
  };

  const alignH = (pos: 'left' | 'center' | 'right') => {
    if (isSingleGroup && derivedBounds) {
      const x = pos === 'left'
        ? 0
        : pos === 'right'
          ? canvasW - derivedBounds.width
          : Math.round((canvasW - derivedBounds.width) / 2);
      setGeometry({ x });
      pushHistory('align_layers');
      return;
    }
    if (isMulti) {
      const frame = alignmentFrame(geometryTargets, output);
      geometryTargets.forEach((target) => {
        const update = alignBox(target, pos, frame);
        if (update.x !== undefined) updateGeometryTarget(target, { x: Math.round(update.x) });
      });
    } else {
      selected.forEach((el) => {
        let x: number;
        if (pos === 'left') x = 0;
        else if (pos === 'right') x = canvasW - el.width;
        else x = Math.round((canvasW - el.width) / 2);
        updateElement(el.id, { x });
      });
    }
    pushHistory('align_layers');
  };

  const alignV = (pos: 'top' | 'middle' | 'bottom') => {
    if (isSingleGroup && derivedBounds) {
      const y = pos === 'top'
        ? 0
        : pos === 'bottom'
          ? canvasH - derivedBounds.height
          : Math.round((canvasH - derivedBounds.height) / 2);
      setGeometry({ y });
      pushHistory('align_layers');
      return;
    }
    if (isMulti) {
      const frame = alignmentFrame(geometryTargets, output);
      geometryTargets.forEach((target) => {
        const update = alignBox(target, pos, frame);
        if (update.y !== undefined) updateGeometryTarget(target, { y: Math.round(update.y) });
      });
    } else {
      selected.forEach((el) => {
        let y: number;
        if (pos === 'top') y = 0;
        else if (pos === 'bottom') y = canvasH - el.height;
        else y = Math.round((canvasH - el.height) / 2);
        updateElement(el.id, { y });
      });
    }
    pushHistory('align_layers');
  };

  const distributeHorizontal = () => {
    const moves = distribute(geometryTargets, 'horizontal-gaps');
    let updated = false;
    for (const target of geometryTargets) {
      const update = moves[target.id];
      if (update) updated = distributeGeometryTarget(target, update) || updated;
    }
    if (updated) pushHistory('distribute_layers');
  };

  const distributeVertical = () => {
    const moves = distribute(geometryTargets, 'vertical-gaps');
    let updated = false;
    for (const target of geometryTargets) {
      const update = moves[target.id];
      if (update) updated = distributeGeometryTarget(target, update) || updated;
    }
    if (updated) pushHistory('distribute_layers');
  };

  const resetToOriginal = () => {
    let updated = false;
    selected.forEach((el) => {
      if (!el.naturalWidth || !el.naturalHeight) return;
      if (isEffectivelyLocked(activeChildren, el)) return;
      if (el.width === el.naturalWidth && el.height === el.naturalHeight) return;
      updated = updateElement(el.id, {
        width: el.naturalWidth,
        height: el.naturalHeight,
      }) || updated;
    });
    if (updated) pushHistory('reset_layer_size');
  };

  const hasImageWithNatural = selected.some(
    (el) => el.naturalWidth && el.naturalHeight,
  );

  return (
    <div className="space-y-3 pt-2 border-t border-studioBorder">
      <InspectorTabGroup for="layout" active={tab}>
      <div className="grid grid-cols-2 gap-2">
        <Stepper
          label={t('designer_label_x', 'X')}
          value={Math.round(geometryPrimary.x)}
          onChange={(n) => setGeometry({ x: n })}
          onCommit={() => pushHistory('move_layer')}
        />
        <Stepper
          label={t('designer_label_y', 'Y')}
          value={Math.round(geometryPrimary.y)}
          onChange={(n) => setGeometry({ y: n })}
          onCommit={() => pushHistory('move_layer')}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] text-newTableText">{t('size', 'Size')}</span>
          <button
            onClick={() => setAspectLocked((v) => !v)}
            className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
              aspectLocked
                ? 'bg-designerAccent/20 text-btnPrimaryAccent'
                : 'text-textColor/40 hover:text-textColor'
            }`}
          >
            {aspectLocked ? t('designer_locked', 'Locked') : t('designer_unlocked', 'Unlocked')}
          </button>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Stepper
            label={t('designer_label_w', 'W')}
            min={1}
            value={Math.round(geometryPrimary.width)}
            onChange={handleWidthChange}
            onCommit={() => pushHistory('resize_layer')}
          />
          <Stepper
            label={t('designer_label_h', 'H')}
            min={1}
            value={Math.round(geometryPrimary.height)}
            onChange={handleHeightChange}
            onCommit={() => pushHistory('resize_layer')}
          />
        </div>
      </div>

      <Slider
        label={t('designer_label_rotation', 'Rotation')}
        suffix="°"
        min={0}
        max={360}
        value={Math.round(primary.rotation)}
        onChange={(n) => updateElementsSilent(ids, { rotation: n })}
        onCommit={() => pushHistory('rotate_layer')}
      />

      </InspectorTabGroup>

      <InspectorTabGroup for="style" active={tab === styleTab ? 'style' : tab}>
      <Slider
        label={t('designer_label_opacity', 'Opacity')}
        suffix="%"
        min={0}
        max={100}
        value={Math.round((primary.opacity ?? 1) * 100)}
        onChange={(n) => updateElementsSilent(ids, { opacity: n / 100 })}
        onCommit={() => pushHistory('change_opacity')}
      />

      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-newTableText">{t('layer_blend_mode', 'Blend mode')}</span>
        <select
          aria-label={t('layer_blend_mode', 'Blend mode')}
          value={primary.blendMode || 'normal'}
          onChange={(e) => setLayerBlend(ids, e.target.value as DesignerBlendMode)}
          className="w-[160px] h-[26px] px-1.5 rounded-md bg-newBgColor border border-studioBorder text-[11px] text-textColor outline-hidden"
        >
          {SELECTABLE_BLEND_MODES.map((m) => (
            <option key={m} value={m}>{BLEND_LABELS[m] || m}</option>
          ))}
        </select>
      </div>
      </InspectorTabGroup>

      <InspectorTabGroup for="layout" active={tab}>
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-newTableText">{t('designer_label_lock', 'Lock')}</span>
        <button
          type="button"
          role="switch"
          aria-checked={!!primary.locked}
          aria-label={t('designer_label_lock', 'Lock')}
          onClick={() => set({ locked: !primary.locked })}
          className={`relative w-[40px] h-[22px] rounded-full transition-colors ${
            primary.locked ? 'bg-designerAccent' : 'bg-studioBorder'
          }`}
        >
          <span
            className={`absolute top-[2px] left-[2px] w-[18px] h-[18px] rounded-full bg-white transition-transform ${
              primary.locked ? 'translate-x-[18px]' : ''
            }`}
          />
        </button>
      </div>

      <div>
        <div className="text-[11px] text-newTableText mb-1">{t('designer_label_flip', 'Flip')}</div>
        <SegmentedControl
          value={primary.flipX ? 'h' : primary.flipY ? 'v' : 'none'}
          options={[
            { value: 'none', label: t('gmb_cta_none', 'None') },
            { value: 'h', label: t('designer_flip_h', 'H-Flip') },
            { value: 'v', label: t('designer_flip_v', 'V-Flip') },
          ]}
          onChange={(v) => set({ flipX: v === 'h', flipY: v === 'v' })}
        />
      </div>

      <InspectorSection
        id="align"
        title={isMulti ? t('designer_align_to_selection', 'Align to selection') : t('designer_align_to_canvas', 'Align to canvas')}
      >
        <div className="flex gap-1">
          <button
            onClick={() => alignV('top')}
            aria-label={isMulti ? t('designer_align_tops', 'Align tops') : t('designer_align_top', 'Align top')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_align_btn_top', '↑ Top')}
          </button>
          <button
            onClick={() => alignV('middle')}
            aria-label={isMulti ? t('designer_align_vertical_centers', 'Align vertical centers') : t('designer_align_vertical_center', 'Align vertical center')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_align_btn_middle', '↕ Middle')}
          </button>
          <button
            onClick={() => alignV('bottom')}
            aria-label={isMulti ? t('designer_align_bottoms', 'Align bottoms') : t('designer_align_bottom', 'Align bottom')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_align_btn_bottom', '↓ Bottom')}
          </button>
        </div>
        <div className="flex gap-1 mt-1">
          <button
            onClick={() => alignH('left')}
            aria-label={isMulti ? t('designer_align_left_edges', 'Align left edges') : t('designer_align_left', 'Align left')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_align_btn_left', '← Left')}
          </button>
          <button
            onClick={() => alignH(ALIGN_CENTER)}
            aria-label={isMulti ? t('designer_align_horizontal_centers', 'Align horizontal centers') : t('designer_align_horizontal_center', 'Align horizontal center')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_align_btn_center', '↔ Center')}
          </button>
          <button
            onClick={() => alignH('right')}
            aria-label={isMulti ? t('designer_align_right_edges', 'Align right edges') : t('designer_align_right', 'Align right')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_align_btn_right', '→ Right')}
          </button>
        </div>
        {selected.length >= 3 && (
          <div className="flex gap-1 mt-1">
            <button
              onClick={distributeHorizontal}
              aria-label={t('designer_distribute_horizontally', 'Distribute horizontally')}
              className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
            >
              {t('designer_distribute_btn_h', '↔ H')}
            </button>
            <button
              onClick={distributeVertical}
              aria-label={t('designer_distribute_vertically', 'Distribute vertically')}
              className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
            >
              {t('designer_distribute_btn_v', '↕ V')}
            </button>
          </div>
        )}
      </InspectorSection>

      <InspectorSection id="layer-order" title={t('designer_label_layer_order', 'Layer order')}>
        <div className="grid grid-cols-2 gap-1">
          <button
            onClick={() => reorder(ids, 'back')}
            aria-label={t('designer_send_to_back', 'Send to back')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_layer_btn_back', '⤒ Back')}
          </button>
          <button
            onClick={() => reorder(ids, 'backward')}
            aria-label={t('designer_send_backward', 'Send backward')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_layer_btn_bwd', '↓ Backward')}
          </button>
          <button
            onClick={() => reorder(ids, 'forward')}
            aria-label={t('designer_bring_forward', 'Bring forward')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_layer_btn_fwd', '↑ Forward')}
          </button>
          <button
            onClick={() => reorder(ids, 'front')}
            aria-label={t('designer_bring_to_front', 'Bring to front')}
            className="flex-1 h-7 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
          >
            {t('designer_layer_btn_front', '⤓ Front')}
          </button>
        </div>
      </InspectorSection>

      {hasImageWithNatural && (
        <button
          onClick={resetToOriginal}
          className="w-full px-3 py-2 rounded-md text-[12px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
        >
          {t('designer_reset_to_original_size', 'Reset to original size')}
        </button>
      )}
      </InspectorTabGroup>
    </div>
  );
};
