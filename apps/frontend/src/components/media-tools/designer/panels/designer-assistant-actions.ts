import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { alignBox, alignmentFrame, distribute, type DistributeMode } from '@postmill-ai/nestjs-libraries/media/designer-doc/align-distribute';
import { isEffectivelyLocked } from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import type { DesignerElement } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { selectionGeometryTargets, selectionTargetGeometryPatches } from '../group-selection';

export type DesignerSuggestionAction =
  | { type: 'align'; position: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom' }
  | { type: 'distribute'; mode: DistributeMode };

export type DesignerSuggestionScope = {
  mode: 'image' | 'video';
  outputIndex: number;
  pageNumber: number;
  selectedIds: string[];
};

export type DesignerSuggestionActionStatus =
  | 'ready'
  | 'stale'
  | 'needs-selection'
  | 'needs-three'
  | 'unsupported';

type Store = ReturnType<typeof import('../designer.store').createDesignerStore>;

export const captureDesignerSuggestionScope = (store: Store): DesignerSuggestionScope => {
  const state = store.getState();
  return {
    mode: state.doc.mode || 'image',
    outputIndex: state.currentOutput,
    pageNumber: state.currentPage,
    selectedIds: [...state.selectedIds],
  };
};

export const designerSuggestionSelection = (store: Store) => {
  const state = store.getState();
  if (state.doc.mode === 'video') return [];
  const output = state.doc.outputs[state.currentOutput];
  if (!output || !('children' in output)) return [];
  const selected = new Set(state.selectedIds);
  return pageChildren(output, state.currentPage)
    .filter((element) => selected.has(element.id))
    .slice(0, 50)
    .map((element) => ({
      type: element.type,
      x: element.x,
      y: element.y,
      width: element.width,
      height: element.height,
    }));
};

export const designerSuggestionActionStatus = (
  store: Store,
  action: DesignerSuggestionAction,
  scope: DesignerSuggestionScope,
): DesignerSuggestionActionStatus => {
  const state = store.getState();
  const selectedIds = new Set(state.selectedIds);
  const sameSelection = selectedIds.size === scope.selectedIds.length &&
    scope.selectedIds.every((id) => selectedIds.has(id));
  if (
    (state.doc.mode || 'image') !== scope.mode ||
    state.currentOutput !== scope.outputIndex ||
    state.currentPage !== scope.pageNumber ||
    !sameSelection
  ) {
    return 'stale';
  }
  if (scope.mode !== 'image') return 'unsupported';
  const output = state.doc.outputs[state.currentOutput];
  if (!output || !('children' in output)) return 'stale';
  if (!scope.selectedIds.length) return 'needs-selection';
  if (action.type === 'distribute' && scope.selectedIds.length < 3) return 'needs-three';
  return 'ready';
};

export const applyDesignerSuggestionAction = (
  store: Store,
  action: DesignerSuggestionAction,
  scope: DesignerSuggestionScope,
): DesignerSuggestionActionStatus => {
  const status = designerSuggestionActionStatus(store, action, scope);
  if (status !== 'ready') return status;

  const state = store.getState();
  const output = state.doc.outputs[state.currentOutput];
  if (!output || !('children' in output)) return 'stale';
  const elements = pageChildren(output, state.currentPage);
  const targets = selectionGeometryTargets(elements, state.selectedIds);
  if (!targets.length || (action.type === 'distribute' && targets.length < 3)) {
    return 'stale';
  }
  const canMove = (element: DesignerElement) => !isEffectivelyLocked(elements, element);
  let updated = false;

  if (action.type === 'distribute') {
    const patches = distribute(targets, action.mode);
    for (const target of targets) {
      const patch = patches[target.id];
      if (!patch) continue;
      for (const memberPatch of selectionTargetGeometryPatches(elements, target, patch, canMove)) {
        updated = state.updateElement(memberPatch.id, memberPatch.updates) || updated;
      }
    }
  } else {
    const frame = alignmentFrame(targets, output);
    for (const target of targets) {
      const patch = alignBox(target, action.position, frame);
      for (const memberPatch of selectionTargetGeometryPatches(elements, target, patch, canMove)) {
        updated = state.updateElement(memberPatch.id, memberPatch.updates) || updated;
      }
    }
  }

  if (updated) state.pushHistory('apply_design_suggestion');
  return 'ready';
};
