import type { DesignAutosave, SaveResult } from './designer-autosave';
import type { createDesignerStore } from './designer.store';
import { runManualSave } from './manual-save';

type DesignerStoreApi = ReturnType<typeof createDesignerStore>;

export const saveAndResetForDesignerHome = async ({
  store,
  designAutosave,
  confirmDiscardIfDirty,
  onSaveFailed,
}: {
  store: DesignerStoreApi;
  designAutosave: DesignAutosave;
  confirmDiscardIfDirty: () => Promise<boolean>;
  onSaveFailed: () => void;
}): Promise<boolean> => {
  let result: SaveResult;
  try {
    result = await runManualSave(store, designAutosave);
  } catch {
    result = 'failed';
  }

  if (result === 'failed' && !store.getState().isDirty) {
    onSaveFailed();
    return false;
  }
  if (store.getState().isDirty && !(await confirmDiscardIfDirty())) return false;

  store.getState().reset();
  return true;
};

export const isDesignerHomeClick = (event: MouseEvent): boolean => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return false;
  }

  const anchor = (event.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!anchor || (anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download')) {
    return false;
  }

  const url = new URL(anchor.href, window.location.href);
  return (
    url.origin === window.location.origin &&
    url.pathname === '/media/designer' &&
    !url.search &&
    !url.hash
  );
};
