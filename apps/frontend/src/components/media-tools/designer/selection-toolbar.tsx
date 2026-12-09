'use client';

import React, { FC } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import type { DesignerElement } from './designer.store';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { CropToolIcon, ObjectSelectIcon } from '@postmill-ai/frontend/components/ui/icons/designer-tools';
import { getTool } from './tools';

interface ToolbarProps {
  store: any;
  aiActive?: boolean;
  onAiRemoveBg?: () => void;
  onAiUpscale?: (scale: number) => void;
  onAiInpaint?: () => void;
}

const Btn: FC<{ onClick: () => void; title: string; hint?: string; children: React.ReactNode }> = ({
  onClick,
  title,
  hint,
  children,
}) => (
  <button
    onClick={onClick}
    title={title}
    aria-label={title}
    data-tooltip-id={hint ? 'tooltip' : undefined}
    data-tooltip-content={hint ? `${title} — ${hint}` : undefined}
    className="w-8 h-8 flex items-center justify-center rounded-sm text-textColor/80 hover:bg-studioBorder/40 hover:text-textColor text-[14px] transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
  >
    {children}
  </button>
);

// Contextual selection toolbar (A2): high-frequency actions surfaced at the top
// of the canvas when one or more elements are selected.
export const SelectionToolbar = React.memo(function SelectionToolbar({
  store,
  aiActive,
  onAiRemoveBg,
  onAiUpscale,
  onAiInpaint,
}: ToolbarProps) {
  const t = useT();
  const doc = store((s: any) => s.doc);
  const currentOutput = store((s: any) => s.currentOutput);
  const selectedIds: string[] = store((s: any) => s.selectedIds);
  const currentPage = store((s: any) => s.currentPage);
  const updateElements = store((s: any) => s.updateElements);
  const removeElements = store((s: any) => s.removeElements);
  const duplicateElements = store((s: any) => s.duplicateElements);
  const reorder = store((s: any) => s.reorder);
  const groupSelection = store((s: any) => s.groupSelection);
  const ungroupSelection = store((s: any) => s.ungroupSelection);

  if (!selectedIds.length) return null;
  const selected: DesignerElement[] = (pageChildren(doc.outputs[currentOutput] as any, currentPage) || []).filter(
    (c: DesignerElement) => selectedIds.includes(c.id)
  );
  if (!selected.length) return null;
  const allLocked = selected.every((s) => s.locked);
  const canGroup = selectedIds.length >= 2;
  const canUngroup = selected.some((s) => s.groupId);
  const singleImage = selected.length === 1 && selected[0].type === 'image';
  const canCrop = selected.length === 1 &&
    (selected[0].type === 'image' || selected[0].type === 'raster') &&
    !selected[0].locked && !selected[0].hidden && !doc.outputs[currentOutput]?.frozen;
  const showAi = !!aiActive && singleImage;
  const canObjectSelect = showAi && !!selected[0].src && !selected[0].locked && !selected[0].hidden && !doc.outputs[currentOutput]?.frozen;
  const cropTool = getTool('crop')!;
  const objectTool = getTool('object-select')!;

  return (
    // The docked workspace is a flex sibling, so its own 320px is already
    // excluded from this wrapper; centre on the canvas the user can see.
    <div
      data-selection-toolbar
      className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex w-max max-w-[calc(100%_-_1rem)] flex-wrap items-center justify-center gap-1 px-2 py-1 rounded-lg bg-newBgColorInner border border-studioBorder shadow-lg mobile:hidden"
    >
      {canCrop && (
        <>
          <Btn
            onClick={() => store.getState().setActiveTool('crop')}
            title={t('tool_crop', 'Crop')}
            hint={t(cropTool.hintKey, cropTool.hint)}
          >
            <CropToolIcon size={16} />
          </Btn>
          <div className="w-px h-5 bg-studioBorder mx-1" />
        </>
      )}
      {canObjectSelect && (
        <>
          <Btn
            onClick={() => store.getState().setActiveTool('object-select')}
            title={t('tool_object_select', 'Object Selection')}
            hint={t(objectTool.hintKey, objectTool.hint)}
          >
            <ObjectSelectIcon size={16} />
          </Btn>
          <div className="w-px h-5 bg-studioBorder mx-1" />
        </>
      )}
      <Btn onClick={() => reorder(selectedIds, 'front')} title={t('bring_to_front', 'Bring to front')}>⤒</Btn>
      <Btn onClick={() => reorder(selectedIds, 'forward')} title={t('bring_forward', 'Bring forward')}>↑</Btn>
      <Btn onClick={() => reorder(selectedIds, 'backward')} title={t('send_backward', 'Send backward')}>↓</Btn>
      <Btn onClick={() => reorder(selectedIds, 'back')} title={t('send_to_back', 'Send to back')}>⤓</Btn>
      <div className="w-px h-5 bg-studioBorder mx-1" />
      <Btn
        onClick={() => updateElements(selectedIds, { locked: !allLocked })}
        title={allLocked ? t('unlock', 'Unlock') : t('lock', 'Lock')}
      >
        {allLocked ? '🔒' : '🔓'}
      </Btn>
      <Btn onClick={() => duplicateElements(selectedIds)} title={t('duplicate', 'Duplicate')}>⧉</Btn>
      {canGroup && <Btn onClick={() => groupSelection()} title={t('group', 'Group')}>▦</Btn>}
      {canUngroup && <Btn onClick={() => ungroupSelection()} title={t('ungroup', 'Ungroup')}>▢</Btn>}
      <div className="w-px h-5 bg-studioBorder mx-1" />
      <Btn onClick={() => removeElements(selectedIds)} title={t('delete', 'Delete')}>🗑</Btn>
      {showAi && (
        <>
          <div className="w-px h-5 bg-studioBorder mx-1" />
          {onAiRemoveBg && (
            <Btn onClick={onAiRemoveBg} title={t('ai_remove_background', 'AI: Remove background')}>✦</Btn>
          )}
          {onAiUpscale && (
            <Btn onClick={() => onAiUpscale(2)} title={t('ai_upscale_2x', 'AI: Upscale 2×')}>⤢</Btn>
          )}
          {onAiInpaint && (
            <Btn onClick={onAiInpaint} title={t('ai_inpaint', 'AI: Inpaint')}>▦</Btn>
          )}
        </>
      )}
    </div>
  );
});
