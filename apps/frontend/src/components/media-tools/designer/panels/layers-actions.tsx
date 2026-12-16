'use client';

import React, { FC, useEffect, useRef, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import type { DesignerElement, DesignerOutput } from '../designer.store';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { descendantIds, isEffectivelyLocked } from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import { SELECTABLE_BLEND_MODES } from '@postmill-ai/nestjs-libraries/media/designer-doc/pixel-ops';
import { ContextMenu } from '@postmill-ai/frontend/components/ui/context-menu';
import { layerActions } from '../layer-actions';
import { actionLabel, actionLabelKey, type DesignerAction } from '../actions';
import { BLEND_LABELS, blendLabelKey } from './layers-panel';
import {
  LinkLayersIcon,
  LayerStyleIcon,
  LayerMaskIcon,
  ClippingMaskIcon,
  FillAdjustmentIcon,
  NewGroupIcon,
  NewLayerIcon,
  DeleteLayerIcon,
} from '@postmill-ai/frontend/components/ui/icons/designer-tools';

interface LayersActionsProps {
  store: ReturnType<typeof import('../designer.store').createDesignerStore>;
}

const WHITE_MASK =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

type ActionIcon = FC<{ size?: number; className?: string }>;

const actionClass = 'min-w-0 h-[52px] px-1 flex flex-col items-center justify-center gap-1 rounded-md border border-transparent text-[10px] font-medium text-textColor/75 hover:bg-studioBorder/30 hover:text-textColor focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent aria-disabled:opacity-35 aria-disabled:cursor-not-allowed aria-disabled:hover:bg-transparent transition-colors';

const MenuButton: FC<{
  label: string;
  description: string;
  icon: ActionIcon;
  actions: DesignerAction[];
  disabledReason?: string;
}> = ({ label, description, icon: Icon, actions, disabledReason }) => {
  const t = useT();
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const enabled = actions.filter((action) => action.enabled ? action.enabled() : true);
  const reason = disabledReason || (!enabled.length ? description : undefined);

  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!pos}
        aria-disabled={!!reason}
        data-tooltip-id="tooltip"
        data-tooltip-content={reason || description}
        onClick={() => {
          if (reason) return;
          if (pos) {
            setPos(null);
            return;
          }
          const rect = ref.current?.getBoundingClientRect();
          if (rect) setPos({ x: rect.left, y: rect.bottom + 4 });
        }}
        className={actionClass}
      >
        <Icon size={18} />
        <span className="max-w-full truncate">{label}</span>
      </button>
      {pos && (
        <ContextMenu
          x={pos.x}
          y={pos.y}
          ariaLabel={label}
          width={220}
          onClose={() => setPos(null)}
          items={enabled.map((action) => ({
            label: t(actionLabelKey(action), actionLabel(action)),
            onClick: action.run,
          }))}
        />
      )}
    </>
  );
};

const ActionButton: FC<{
  label: string;
  description: string;
  icon: ActionIcon;
  disabledReason?: string;
  danger?: boolean;
  onClick: () => void;
}> = ({ label, description, icon: Icon, disabledReason, danger, onClick }) => (
  <button
    type="button"
    aria-label={label}
    aria-disabled={!!disabledReason}
    data-tooltip-id="tooltip"
    data-tooltip-content={disabledReason || description}
    onClick={() => {
      if (!disabledReason) onClick();
    }}
    className={`${actionClass} ${danger ? 'text-dangerText hover:text-dangerText' : ''}`}
  >
    <Icon size={18} />
    <span className="max-w-full truncate">{label}</span>
  </button>
);

export const LayersActions: FC<LayersActionsProps> = ({ store }) => {
  const t = useT();
  const toaster = useToaster();
  const output = store((state) => state.doc.outputs[state.currentOutput] as DesignerOutput | undefined);
  const selectedIds = store((state) => state.selectedIds);
  const isVideo = store((state) => state.doc.mode === 'video');
  const currentPage = store((state) => state.currentPage);
  const opacityInputRef = useRef<HTMLInputElement>(null);
  const opacityEdited = useRef(false);
  const elements: DesignerElement[] = output ? pageChildren(output, currentPage) : [];
  const selectedEls = elements.filter((element) => selectedIds.includes(element.id));
  const hasSelection = selectedEls.length > 0;
  const outputFrozen = output?.frozen === true;
  const hasLockedSelection = selectedEls.some((element) => isEffectivelyLocked(elements, element));
  const selectedEl = selectedEls[0];
  const selectedOpacity = Math.round((selectedEl?.opacity ?? 1) * 100);

  useEffect(() => {
    if (opacityInputRef.current) opacityInputRef.current.value = String(selectedOpacity);
  }, [selectedEl?.id, selectedOpacity]);

  const actions = layerActions(store as never, () => ({
    selectedEls,
    hasSelection,
    children: elements,
  }), () => toaster.show(
    t('designer_pathfinder_failed', 'Pathfinder could not combine the selected shapes. Try a different selection or operation.'),
    'warning'
  ));
  const byPath = (name: string) => actions.filter((action) => action.submenuPath?.[0] === name);
  const byId = (id: string) => actions.find((action) => action.id === id);
  const clip = byId('layer-clip');
  const group = byId('group');
  const newLayer = byId('layer-new-layer');

  const frozenReason = outputFrozen
    ? t('designer_layers_frozen_hint', 'Unfreeze this format to edit its layers.')
    : undefined;
  const videoReason = isVideo
    ? t('designer_layers_image_only_hint', 'Layer actions are available in image designs.')
    : undefined;
  const selectionReason = frozenReason || videoReason ||
    (!hasSelection
      ? t('designer_layers_select_hint', 'Select a layer first.')
      : hasLockedSelection
        ? t('designer_layers_locked_selection_hint', 'Unlock the selected layers to change them together.')
        : undefined);
  const hasProtectedGroup = selectedEls.some((element) => {
    if (element.type !== 'group') return false;
    return descendantIds(elements, element.id).some((id) => {
      const descendant = elements.find((candidate) => candidate.id === id);
      return descendant && isEffectivelyLocked(elements, descendant);
    });
  });
  const deleteReason = selectionReason || (hasProtectedGroup
    ? t('designer_layers_locked_group_hint', 'Unlock every layer in the selected group before deleting it.')
    : undefined);

  const allLinked = hasSelection && selectedEls.every((element) => !!element.originId);
  const toggleLink = () => {
    const state = store.getState();
    for (const element of selectedEls) {
      if (allLinked) state.unlinkElement(element.id);
      else if (!element.originId) state.relinkElement(element.id, `relink-${element.id}`);
    }
  };

  const commitOpacity = () => {
    const edited = opacityEdited.current;
    opacityEdited.current = false;
    const raw = (opacityInputRef.current?.value ?? '').trim();
    if (!edited || !raw || selectionReason) return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    const value = Math.max(0, Math.min(100, parsed)) / 100;
    const state = store.getState();
    const current = state.doc.outputs[state.currentOutput] as DesignerOutput | undefined;
    const children = current ? pageChildren(current, state.currentPage) : [];
    const selected = children.filter((element) => state.selectedIds.includes(element.id));
    if (!selected.length || selected.every((element) => Math.abs((element.opacity ?? 1) - value) < 0.005)) return;
    state.updateElementsSilent(state.selectedIds, { opacity: value });
    state.pushHistory();
  };

  return (
    <div data-layers-actions className="shrink-0 border-b border-studioBorder bg-newBgColorInner px-3 pb-2 pt-3">
      <div className="mb-2 flex items-center gap-2">
        <select
          aria-label={t('layer_blend_mode', 'Blend mode')}
          value={selectedEl?.blendMode || 'normal'}
          aria-disabled={!!selectionReason}
          disabled={!!selectionReason}
          onChange={(event) => store.getState().setLayerBlend(selectedIds, event.target.value as never)}
          className="h-[30px] min-w-0 flex-1 rounded-md border border-studioBorder bg-newBgColor px-2 text-[11px] text-textColor outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent disabled:opacity-40"
        >
          {SELECTABLE_BLEND_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {t(blendLabelKey(mode), BLEND_LABELS[mode] || mode)}
            </option>
          ))}
        </select>
        <label className="flex shrink-0 items-center gap-1.5">
          <span className="text-[11px] text-textColor/60">{t('layer_opacity', 'Opacity')}</span>
          <input
            type="number"
            min={0}
            max={100}
            aria-label={t('layer_opacity', 'Opacity')}
            key={selectedEl?.id || 'none'}
            ref={opacityInputRef}
            defaultValue={selectedOpacity}
            disabled={!!selectionReason}
            onChange={() => {
              opacityEdited.current = true;
            }}
            onBlur={commitOpacity}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitOpacity();
            }}
            className="h-[30px] w-[52px] rounded-md border border-studioBorder bg-newBgColor px-1.5 text-[11px] text-textColor outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent disabled:opacity-40"
          />
        </label>
      </div>

      <div role="toolbar" aria-label={t('designer_layer_actions', 'Layer actions')} className="grid grid-cols-4 gap-1">
        <ActionButton
          label={t('designer_new_layer_short', 'New')}
          description={t('designer_new_layer_hint', 'Add a transparent layer above the current selection.')}
          icon={NewLayerIcon}
          disabledReason={frozenReason || videoReason || (!newLayer ? videoReason : undefined)}
          onClick={() => newLayer?.run()}
        />
        <ActionButton
          label={t('designer_group_short', 'Group')}
          description={t('designer_group_hint', 'Move the selected layers into a group (Ctrl or Cmd + G).')}
          icon={NewGroupIcon}
          disabledReason={selectionReason || (!group || (group.enabled && !group.enabled()) ? selectionReason : undefined)}
          onClick={() => group?.run()}
        />
        <ActionButton
          label={t('designer_mask_short', 'Mask')}
          description={t('designer_mask_hint', 'Add a white layer mask, then paint black to hide parts of the layer.')}
          icon={LayerMaskIcon}
          disabledReason={selectionReason}
          onClick={() => {
            const state = store.getState();
            for (const element of selectedEls) {
              if (element.maskSrc) continue;
              state.updateElement(element.id, { maskEnabled: true, maskSrc: WHITE_MASK });
            }
            state.pushHistory();
            if (selectedEls[0]) state.setMaskTarget(selectedEls[0].id);
          }}
        />
        <MenuButton
          label={t('designer_effects_short', 'Effects')}
          description={selectionReason || t('designer_effects_hint', 'Add or manage visual effects on the selected layers.')}
          icon={LayerStyleIcon}
          actions={byPath('Layer Style')}
          disabledReason={selectionReason}
        />
        <MenuButton
          label={t('designer_adjust_short', 'Adjust')}
          description={t('designer_adjust_hint', 'Add a solid color, gradient, pattern, or adjustment layer.')}
          icon={FillAdjustmentIcon}
          actions={[...byPath('New Fill Layer'), ...byPath('New Adjustment Layer')]}
          disabledReason={frozenReason || videoReason}
        />
        <ActionButton
          label={t('designer_clip_short', 'Clip')}
          description={t('designer_clip_hint', 'Clip the selected layers to the layer directly below (Ctrl or Cmd + Alt + G).')}
          icon={ClippingMaskIcon}
          disabledReason={selectionReason || (!clip || (clip.enabled && !clip.enabled()) ? selectionReason : undefined)}
          onClick={() => clip?.run()}
        />
        {currentPage === 0 && (
          <ActionButton
            label={allLinked ? t('designer_unlink', 'Unlink') : t('designer_link_short', 'Link')}
            description={allLinked
              ? t('designer_unlink_hint', 'Stop propagating edits from these layers to other formats.')
              : t('designer_link_hint', 'Propagate edits from these layers to their linked formats.')}
            icon={LinkLayersIcon}
            disabledReason={selectionReason}
            onClick={toggleLink}
          />
        )}
        <ActionButton
          label={t('delete', 'Delete')}
          description={t('designer_delete_layers_hint', 'Delete the selected layers. Locked layers stay unchanged.')}
          icon={DeleteLayerIcon}
          disabledReason={deleteReason}
          danger
          onClick={() => store.getState().removeElements(selectedIds)}
        />
      </div>
    </div>
  );
};
