'use client';

import React, { FC, ReactNode, useRef, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { DeleteLayerIcon, DuplicateClipIcon } from '@postmill-ai/frontend/components/ui/icons/designer-tools';
import { RAIL_GROUPS, groupOfTool, railMemoryKey } from './tools';
import { ToolOptionsBar } from './tool-options-bar';
import { trySetPointerCapture } from './pointer-capture';

type Store = ReturnType<typeof import('./designer.store').createDesignerStore>;

const QuickButton: FC<{
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}> = ({ label, onClick, disabled, children }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label={label}
    className="min-w-0 min-h-[48px] mobile:min-h-[44px] px-1 py-1 flex flex-col items-center justify-center gap-0.5 rounded-md text-textColor hover:bg-studioBorder/30 disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
  >
    <span aria-hidden="true" className="text-[17px] leading-none">{children}</span>
    <span className="text-[9px] leading-none">{label}</span>
  </button>
);

export const MobileQuickActions: FC<{
  store: Store;
  onSave: () => void;
  onOpenTools: () => void;
  onToggleInspector: () => void;
}> = ({ store, onSave, onOpenTools, onToggleInspector }) => {
  const t = useT();
  const docMode = store((state) => state.doc.mode);
  const currentOutput = store((state) => state.currentOutput);
  const selectedIds = store((state) => state.selectedIds);
  const selectedClip = store((state) => state.selectedClip);
  const selectedClips = store((state) => state.selectedClips);
  const historyIndex = store((state) => state.historyIndex);
  const historyLength = store((state) => state.history.length);
  const isSaving = store((state) => state.isSaving);
  const hasSelection = docMode === 'video' ? !!selectedClip : selectedIds.length > 0;
  const selectedTrack = store((state) => {
    if (state.doc.mode !== 'video' || !state.selectedClip) return undefined;
    return (state.doc.outputs[state.currentOutput] as any)?.tracks
      ?.find((track: any) => track.id === state.selectedClip!.trackId);
  });

  const duplicate = () => {
    const state = store.getState();
    if (docMode === 'video') {
      if (!selectedClip) return;
      state.duplicateClip(currentOutput, selectedClip.trackId, selectedClip.clipId);
      return;
    }
    state.duplicateElements(selectedIds);
  };
  const remove = () => {
    const state = store.getState();
    if (docMode === 'video') {
      const refs = selectedClips.length
        ? selectedClips
        : selectedClip
          ? [{ trackId: selectedClip.trackId, clipId: selectedClip.clipId }]
          : [];
      if (refs.length) state.removeClips(currentOutput, refs);
      return;
    }
    state.removeElements(selectedIds);
  };

  return (
    <div className="hidden mobile:grid grid-cols-7 gap-1 px-2 py-1.5 mobile:py-1 border-t border-studioBorder bg-newBgColorInner shrink-0" role="toolbar" aria-label={t('designer_quick_actions', 'Designer quick actions')}>
      <QuickButton label={t('undo', 'Undo')} onClick={() => store.getState().undo()} disabled={historyIndex <= 0}>↩</QuickButton>
      <QuickButton label={t('redo', 'Redo')} onClick={() => store.getState().redo()} disabled={historyIndex >= historyLength - 1}>↪</QuickButton>
      <QuickButton label={t('duplicate', 'Duplicate')} onClick={duplicate} disabled={!hasSelection || !!selectedTrack?.locked}>
        <DuplicateClipIcon size={17} />
      </QuickButton>
      <QuickButton label={t('delete', 'Delete')} onClick={remove} disabled={!hasSelection || !!selectedTrack?.locked}>
        <DeleteLayerIcon size={17} />
      </QuickButton>
      <QuickButton label={t('save', 'Save')} onClick={onSave} disabled={isSaving}>✓</QuickButton>
      <QuickButton label={t('designer_tools', 'Tools')} onClick={onOpenTools}>☰</QuickButton>
      <QuickButton label={t('inspector_panel_label', 'Inspector')} onClick={onToggleInspector}>☷</QuickButton>
    </div>
  );
};

type MobileToolsSheetProps = {
  activeTool: string;
  lastToolPerGroup: Record<string, string>;
  aiAvailable: boolean;
  onSelect: (toolId: string) => void;
  activeToolOptions: Record<string, unknown>;
  onToolOptionChange: (key: string, value: unknown) => void;
  onOpenBrand: () => void;
};

export const MobileToolsSheet: FC<MobileToolsSheetProps> = ({ activeTool, lastToolPerGroup, aiAvailable, onSelect, activeToolOptions, onToolOptionChange, onOpenBrand }) => {
  const t = useT();
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={onOpenBrand} className="col-span-2 min-h-[40px] rounded-md border border-studioBorder text-[12px] text-textColor hover:bg-boxHover">
          {t('brand_label', 'Brand')}
        </button>
        {RAIL_GROUPS.map((group) => {
          const tools = group.tools.filter((tool) => !tool.requiresAi || aiAvailable);
          if (!tools.length) return null;
          const available = tools.filter((tool) => !tool.pending);
          const shown = available.find((tool) => tool.id === lastToolPerGroup[railMemoryKey(group.id)]) || available[0];
          const Icon = shown.icon;
          const groupLabel = t(`designer_tool_group_${group.id}`, group.id.charAt(0).toUpperCase() + group.id.slice(1));
          const expanded = expandedGroup === group.id;
          const active = tools.some((tool) => tool.id === activeTool);
          return (
            <div key={group.id} className={expanded ? 'col-span-2' : ''}>
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => onSelect(shown.id)}
                  aria-pressed={active}
                  data-tooltip-id="tooltip"
                  data-tooltip-content={`${t(shown.labelKey, shown.label)} — ${t(shown.hintKey, shown.hint)}`}
                  className={`min-w-0 flex-1 min-h-[52px] px-2 py-2 flex items-center gap-2 rounded-md border text-start ${
                    active
                      ? 'border-designerAccent bg-designerAccent/15 text-btnPrimaryAccent'
                      : 'border-studioBorder text-textColor hover:bg-boxHover'
                  }`}
                >
                  <Icon size={18} />
                  <span className="text-[12px]">{t(shown.labelKey, shown.label)}</span>
                </button>
                {tools.length > 1 && (
                  <button
                    type="button"
                    aria-label={expanded
                      ? t('designer_hide_tool_group', 'Hide {{group}} tools', { group: groupLabel })
                      : t('designer_show_tool_group', 'Show {{group}} tools', { group: groupLabel })}
                    aria-expanded={expanded}
                    onClick={() => setExpandedGroup(expanded ? null : group.id)}
                    className="w-[40px] shrink-0 rounded-md border border-studioBorder text-textColor hover:bg-boxHover"
                  >
                    <span aria-hidden="true">{expanded ? '⌃' : '⌄'}</span>
                  </button>
                )}
              </div>
              {expanded && (
                <div className="mt-1 grid grid-cols-2 gap-1 rounded-md border border-studioBorder p-1">
                  {tools.map((tool) => {
                    const ToolIcon = tool.icon;
                    const shortcut = groupOfTool(tool.id)?.shortcut.toUpperCase() || '';
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        disabled={tool.pending}
                        aria-pressed={tool.id === activeTool}
                        onClick={() => onSelect(tool.id)}
                        data-tooltip-id="tooltip"
                        data-tooltip-content={tool.pending
                          ? t('tool_pending_hint', '{{tool}} is not available yet', {
                              tool: t(tool.labelKey, tool.label),
                              interpolation: { escapeValue: false },
                            })
                          : `${t(tool.labelKey, tool.label)} (${shortcut}) — ${t(tool.hintKey, tool.hint)}`}
                        className={`min-h-[44px] px-2 py-1.5 flex items-center gap-2 rounded-sm text-start text-[12px] disabled:opacity-40 disabled:cursor-not-allowed ${
                          tool.id === activeTool ? 'bg-designerAccent/15 text-btnPrimaryAccent' : 'text-textColor hover:bg-boxHover'
                        }`}
                      >
                        <ToolIcon size={16} />
                        <span className="flex-1">{t(tool.labelKey, tool.label)}</span>
                        <span className="text-[10px] text-textColor/40">{shortcut}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <ToolOptionsBar activeTool={activeTool} options={activeToolOptions} onChange={onToolOptionChange} />
    </div>
  );
};

export type MobileSheetSnap = 'half' | 'expanded';

export const MobileSheetHeader: FC<{
  title: string;
  snap: MobileSheetSnap;
  onSnapChange: (snap: MobileSheetSnap) => void;
  onClose: () => void;
}> = ({ title, snap, onSnapChange, onClose }) => {
  const t = useT();
  const dragStart = useRef<{ pointerId: number; clientY: number } | null>(null);
  const resizeLabel = t('designer_resize_sheet', 'Resize {{title}} panel', { title });
  const snapDown = () => {
    if (snap === 'expanded') onSnapChange('half');
    else onClose();
  };
  const cancelDrag = (pointerId: number) => {
    if (dragStart.current?.pointerId === pointerId) dragStart.current = null;
  };
  return (
    <div className="flex items-center gap-2 border-b border-studioBorder px-3 py-2 shrink-0">
      <div
        role="button"
        tabIndex={0}
        aria-label={resizeLabel}
        title={resizeLabel}
        className="hidden mobile:flex h-10 w-11 shrink-0 cursor-row-resize touch-none items-center justify-center rounded-sm text-textColor/70 hover:bg-studioBorder/30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
        onPointerDown={(event) => {
          if (dragStart.current || (event.pointerType === 'mouse' && event.button !== 0)) return;
          dragStart.current = { pointerId: event.pointerId, clientY: event.clientY };
          trySetPointerCapture(event.currentTarget, event.pointerId);
        }}
        onPointerUp={(event) => {
          const start = dragStart.current;
          if (!start || start.pointerId !== event.pointerId) return;
          dragStart.current = null;
          const delta = event.clientY - start.clientY;
          if (delta < -32) onSnapChange('expanded');
          else if (delta > 32) snapDown();
        }}
        onPointerCancel={(event) => cancelDrag(event.pointerId)}
        onLostPointerCapture={(event) => cancelDrag(event.pointerId)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            onSnapChange('expanded');
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            snapDown();
          }
        }}
      >
        <span aria-hidden="true" className="h-1.5 w-7 rounded-full bg-textColor/40" />
      </div>
      <div className="flex-1 truncate text-[12px] font-medium uppercase tracking-wider text-textColor/60">
        {title}
      </div>
      <div className="hidden mobile:flex items-center gap-1">
        <button
          type="button"
          aria-pressed={snap === 'half'}
          onClick={() => onSnapChange('half')}
          className="min-h-[32px] rounded-sm px-2 text-[11px] text-textColor/70 hover:bg-studioBorder/30"
        >
          {t('designer_sheet_half', 'Half')}
        </button>
        <button
          type="button"
          aria-pressed={snap === 'expanded'}
          onClick={() => onSnapChange('expanded')}
          className="min-h-[32px] rounded-sm px-2 text-[11px] text-textColor/70 hover:bg-studioBorder/30"
        >
          {t('designer_sheet_expand', 'Expand')}
        </button>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('collapse_panel', 'Collapse panel')}
        title={t('collapse_panel', 'Collapse panel')}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-textColor/60 hover:bg-studioBorder/30 hover:text-textColor"
      >
        <span className="mobile:hidden">›</span>
        <span className="hidden mobile:inline">⌄</span>
      </button>
    </div>
  );
};

type MobileWorkspaceSheetProps = {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  header?: ReactNode;
  footer?: ReactNode;
  snap?: MobileSheetSnap;
  onSnapChange?: (snap: MobileSheetSnap) => void;
};

const MobileWorkspaceSheetContent: FC<MobileWorkspaceSheetProps> = ({
  open,
  title,
  onClose,
  children,
  header,
  footer,
  snap: controlledSnap,
  onSnapChange,
}) => {
  const [internalSnap, setInternalSnap] = useState<MobileSheetSnap>('half');
  const snap = controlledSnap ?? internalSnap;
  const setSnap = onSnapChange ?? setInternalSnap;
  if (!open) return null;
  return (
    <section
      aria-label={title}
      className={`absolute inset-x-0 bottom-0 z-30 hidden max-h-full min-h-0 shrink-0 flex-col rounded-t-xl border-t border-studioBorder bg-newBgColorInner shadow-xl mobile:flex ${snap === 'half' ? 'h-[32dvh]' : 'h-[65dvh]'}`}
    >
      <MobileSheetHeader title={title} snap={snap} onSnapChange={setSnap} onClose={onClose} />
      {header && <div className="shrink-0">{header}</div>}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">{children}</div>
      {footer}
    </section>
  );
};

export const MobileWorkspaceSheet: FC<MobileWorkspaceSheetProps> = (props) => (
  <MobileWorkspaceSheetContent key={props.open ? 'open' : 'closed'} {...props} />
);

export const MobileToolsDialog: FC<MobileToolsSheetProps & {
  open: boolean;
  onClose: () => void;
}> = ({ open, onClose, ...sheetProps }) => {
  const t = useT();
  return (
    <MobileWorkspaceSheet open={open} title={t('designer_tools', 'Tools')} onClose={onClose}>
      <MobileToolsSheet {...sheetProps} />
    </MobileWorkspaceSheet>
  );
};
