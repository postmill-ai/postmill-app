import i18next from '@postmill-ai/react/translation/i18next';
import type { DesignAutosave } from './designer-autosave';
import type { createDesignerStore } from './designer.store';
import { runManualSave } from './manual-save';
import { readErrorMessage } from './read-error-message';

type DesignerStoreApi = ReturnType<typeof createDesignerStore>;

/**
 * Move a design between folders. The PUT bumps the row's `updatedAt` without
 * touching the document, so adopt the returned revision — otherwise the next
 * autosave sends the pre-move revision and the server rejects it with 409.
 *
 * Unsaved edits are landed before the move: the unconditional folder PUT would
 * bump the row underneath an autosave already on the wire, turning the user's
 * own save into a false conflict. `saveNow` joins an in-flight write for the
 * same document instead of sending a second PUT.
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
  if (!store.getState().designId || store.getState().isDirty) {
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
  if (!response.ok) {
    throw new Error(
      response.status === 429
        ? i18next.t('rate_limited', 'Too many requests. Please slow down and try again in a moment.')
        : await readErrorMessage(response, moveFailedMessage)
    );
  }
  const data = await response.json().catch(() => null);
  if (typeof data?.updatedAt === 'string') {
    store.getState().setDesignUpdatedAt(data.updatedAt);
  }
  store.getState().setDesignFolder(folder);
  return true;
};
