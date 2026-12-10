import { describe, expect, it, vi } from 'vitest';
import type { DesignAutosave } from './designer-autosave';
import { moveDesignToFolder } from './designer-move';
import { createDesignerStore } from './designer.store';

const okJson = (body: unknown) =>
  ({ ok: true, json: async () => body }) as Response;

const autosaveFor = (
  store: ReturnType<typeof createDesignerStore>
): DesignAutosave => ({
  save: vi.fn(),
  saveNow: vi.fn().mockResolvedValue('persisted'),
  ensureCreated: vi.fn(async () => {
    const id = store.getState().designId ?? 'created-design';
    store.getState().setDesignId(id);
    return id;
  }),
  createInFlight: vi.fn(() => null),
});

const loadedStore = () => {
  const store = createDesignerStore(1080, 1080);
  store.getState().loadDesign(store.getState().doc, 'design-1', 'Campaign', null, null, {
    updatedAt: '2026-12-10T12:00:00.000Z',
  });
  return store;
};

describe('moveDesignToFolder', () => {
  it('adopts the bumped revision so the next autosave is not stale', async () => {
    const store = loadedStore();
    const fetchMock = vi.fn().mockResolvedValue(okJson({
      id: 'design-1',
      updatedAt: '2026-12-10T12:03:00.000Z',
    }));

    await expect(moveDesignToFolder({
      store,
      designAutosave: autosaveFor(store),
      fetchFn: fetchMock,
      folder: { id: 'folder-1', name: 'Campaigns' },
      moveFailedMessage: 'Failed to move design',
    })).resolves.toBe(true);

    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string))
      .toEqual({ folderId: 'folder-1' });
    expect(store.getState().designFolder).toEqual({ id: 'folder-1', name: 'Campaigns' });
    expect(store.getState().designUpdatedAt).toBe('2026-12-10T12:03:00.000Z');
  });

  it('does not adopt a revision or folder when the move fails', async () => {
    const store = loadedStore();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'Folder unavailable' }),
    } as Response);

    await expect(moveDesignToFolder({
      store,
      designAutosave: autosaveFor(store),
      fetchFn: fetchMock,
      folder: { id: 'folder-1', name: 'Campaigns' },
      moveFailedMessage: 'Failed to move design',
    })).rejects.toThrow('Folder unavailable');

    expect(store.getState().designFolder).toBeNull();
    expect(store.getState().designUpdatedAt).toBe('2026-12-10T12:00:00.000Z');
  });

  it('creates the design before moving an unsaved one', async () => {
    const store = createDesignerStore(1080, 1080);
    const designAutosave = autosaveFor(store);
    const fetchMock = vi.fn().mockResolvedValue(okJson({
      id: 'created-design',
      updatedAt: '2026-12-10T12:04:00.000Z',
    }));

    await expect(moveDesignToFolder({
      store,
      designAutosave,
      fetchFn: fetchMock,
      folder: null,
      moveFailedMessage: 'Failed to move design',
    })).resolves.toBe(true);

    expect(designAutosave.ensureCreated).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe('/media/designs/created-design');
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string))
      .toEqual({ folderId: null });
  });
});
