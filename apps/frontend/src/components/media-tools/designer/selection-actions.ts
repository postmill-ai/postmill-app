import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import type { DesignerOutput } from './designer.store';

type DesignerStoreApi = ReturnType<
  typeof import('./designer.store').createDesignerStore
>;

export const selectAllLayers = (store: DesignerStoreApi): void => {
  const state = store.getState();
  if (state.doc.mode === 'video') return;
  const output = state.doc.outputs[state.currentOutput] as DesignerOutput | undefined;
  if (!output || !('children' in output)) return;
  state.setSelectedIds(
    pageChildren(output, state.currentPage)
      .filter((element) => !element.hidden)
      .map((element) => element.id)
  );
};

export const deselectAllLayers = (store: DesignerStoreApi): void => {
  store.getState().setSelectedIds([]);
};
