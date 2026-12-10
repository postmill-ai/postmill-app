import type { DesignAutosave } from './designer-autosave';
import type { createDesignerStore } from './designer.store';
import { runManualSave } from './manual-save';

type DesignerStoreApi = ReturnType<typeof createDesignerStore>;

/**
 * Move a design between folders. The PUT bumps the row's `updatedAt` without
 * touching the document, so adopt the returned revision — otherwise the next
 * autosave sends the pre-move revision and the server rejects it with 409.
 */
export const moveDesignToFolder = async ({
  store,
  designAutosave,
  fetchFn,
  folder,
  moveFailedMessage,
}: {
  store: DesignerStoreApi;
  designAutosave: DesignAutosave;
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
  folder: { id: string; name: string } | null;
  moveFailedMessage: string;
}): Promise<boolean> => {
  if (!store.getState().designId) {
    const current = store.getState();
    if (!current.isDirty) current.setDesignName(current.designName);
    await runManualSave(store, designAutosave);
  }
  const designId = store.getState().designId;
  if (!designId) throw new Error(moveFailedMessage);
  const response = await fetchFn(`/media/designs/${designId}`, {
    method: 'PUT',
    body: JSON.stringify({ folderId: folder?.id || null }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.message || moveFailedMessage);
  }
  if (typeof data?.updatedAt === 'string') {
    store.getState().setDesignUpdatedAt(data.updatedAt);
  }
  store.getState().setDesignFolder(folder);
  return true;
};
