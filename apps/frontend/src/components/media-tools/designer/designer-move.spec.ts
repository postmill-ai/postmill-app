import { describe, expect, it, vi } from 'vitest';
import { createDesignAutosave, type DesignAutosave, type PreviewUpload } from './designer-autosave';
import { moveDesignToFolder } from './designer-move';
import { createDesignerStore } from './designer.store';

const flush = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
};

const okJson = (body: unknown) =>
  ({ ok: true, json: async () => body }) as Response;

const callsTo = (fetchMock: ReturnType<typeof vi.fn>, method: string, url: string) =>
  fetchMock.mock.calls.filter(
    ([u, init]) => u === url && (init as RequestInit | undefined)?.method === method
  );

const addText = (store: ReturnType<typeof createDesignerStore>, text: string) => {
  store.getState().addElement({
    id: '',
    type: 'text',
    x: 0,
    y: 0,
    width: 100,
    height: 30,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    text,
  });
};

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
  invalidatePendingWrites: vi.fn(),
  persistRestored: vi.fn(async () => 'persisted' as const),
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

  it('replaces a throttled move body with the localized rate-limit notice', async () => {
    const store = loadedStore();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }),
    } as Response);

    await expect(moveDesignToFolder({
      store,
      designAutosave: autosaveFor(store),
      fetchFn: fetchMock,
      folder: { id: 'folder-1', name: 'Campaigns' },
      moveFailedMessage: 'Failed to move design',
    })).rejects.toThrow('Too many requests. Please slow down and try again in a moment.');

    expect(store.getState().designFolder).toBeNull();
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

  it('lands an in-flight autosave before moving so the move is not a false conflict', async () => {
    const store = loadedStore();
    addText(store, 'Unsaved edit');
    const localDoc = store.getState().doc;
    let releaseAutosave: (response: Response) => void = () => {};
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string);
      if (body.folderId !== undefined) {
        return Promise.resolve(okJson({
          id: 'design-1',
          updatedAt: '2026-12-10T12:03:00.000Z',
        }));
      }
      return new Promise<Response>((resolve) => {
        releaseAutosave = resolve;
      });
    });
    const resolveConflict = vi.fn();
    const designAutosave = createDesignAutosave({
      store,
      fetchFn: fetchMock,
      uploadPreview: vi.fn().mockResolvedValue({} as PreviewUpload),
      resolveConflict,
    });

    designAutosave.save(localDoc);
    await flush();
    expect(callsTo(fetchMock, 'PUT', '/media/designs/design-1')).toHaveLength(1);

    const movePromise = moveDesignToFolder({
      store,
      designAutosave,
      fetchFn: fetchMock,
      folder: { id: 'folder-1', name: 'Campaigns' },
      moveFailedMessage: 'Failed to move design',
    });
    await flush();
    // The folder PUT waits for the in-flight document save instead of racing
    // it and bumping the row underneath.
    expect(callsTo(fetchMock, 'PUT', '/media/designs/design-1')).toHaveLength(1);

    releaseAutosave(okJson({
      doc: localDoc,
      updatedAt: '2026-12-10T12:01:00.000Z',
    }));
    await expect(movePromise).resolves.toBe(true);

    const puts = callsTo(fetchMock, 'PUT', '/media/designs/design-1');
    expect(puts).toHaveLength(2);
    expect(JSON.parse((puts[0][1] as RequestInit).body as string)).toMatchObject({
      updatedAt: '2026-12-10T12:00:00.000Z',
    });
    expect(JSON.parse((puts[1][1] as RequestInit).body as string))
      .toEqual({ folderId: 'folder-1' });
    expect(resolveConflict).not.toHaveBeenCalled();
    expect(store.getState().designUpdatedAt).toBe('2026-12-10T12:03:00.000Z');
  });
});
