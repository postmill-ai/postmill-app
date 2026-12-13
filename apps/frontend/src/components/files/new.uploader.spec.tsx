import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  beginNoWorkspaceBatch,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceBatch,
  flushExpiredNoWorkspaceBatchNotices,
  isNoWorkspaceBatchActive,
  markNoWorkspaceRedirectPending,
  readNoWorkspacePendingMedia,
  readNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
  toast: vi.fn(),
  navigateToNoWorkspace: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class BasePlugin {}

  class Uppy {
    files: Record<string, any> = {};
    handlers: Record<string, ((...args: any[]) => any)[]> = {};

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}

    use() {}

    on(event: string, callback: (...args: any[]) => any) {
      (this.handlers[event] ||= []).push(callback);
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    setFileMeta() {}

    setFileState() {}

    setOptions() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    clear() {}

    emit(event: string, ...args: any[]) {
      return Promise.all(
        (this.handlers[event] || []).map((callback) => callback(...args)),
      );
    }
  }

  return { default: Uppy, Uppy, BasePlugin };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {},
}));

vi.mock('@uppy/react', () => ({
  Dashboard: () => null,
}));

vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class Plugin {}, options: {} }),
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: h.transloadit,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({ setLocked: h.setLocked }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock(
  '@postmill-ai/frontend/components/layout/no.workspace',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@postmill-ai/frontend/components/layout/no.workspace')
      >();
    return {
      ...actual,
      navigateToNoWorkspace: h.navigateToNoWorkspace,
    };
  },
);

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const saveMediaResponse = (status: number, body: Record<string, unknown>) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const noWorkspaceResponse = () =>
  saveMediaResponse(403, {
    statusCode: 403,
    error: 'NO_WORKSPACE',
    message: 'Your account is not a member of an active workspace',
  });

const transloaditBatch = (
  files: { id: string; name: string; order: number }[],
) => ({
  successful: files.map(({ id, order }) => ({
    id,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [],
  transloadit: [
    {
      results: {
        ':original': files.map(({ name, order }) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: { addedOrder: String(order) },
        })),
      },
    },
  ],
});

const saveByName = (
  handler: (name: string) => ReturnType<typeof saveMediaResponse>,
) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return { json: async () => limits };
    }
    const { name } = JSON.parse(String(init?.body));
    return handler(name);
  });

const savedMedia = (id: string, name: string) => ({
  id,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
});

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    }),
  );
  return { onUploadSuccess, onStart, onEnd };
};

const saveInits = (fetch: ReturnType<typeof saveByName>) =>
  (fetch.mock.calls as [string, RequestInit | undefined][])
    .filter(([url]) => url === '/files/save-media')
    .map(([, init]) => init);

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.navigateToNoWorkspace.mockReset();
  window.sessionStorage.clear();
  h.fetch = vi.fn(async (url: string) => {
    if (url === '/files/limits') {
      return { json: async () => limits };
    }
    return saveMediaResponse(200, savedMedia('media-1', 'a.png'));
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  flushExpiredNoWorkspaceBatchNotices();
  while (isNoWorkspaceBatchActive()) {
    endNoWorkspaceBatch();
  }
  consumeNoWorkspaceRedirectPending();
  window.sessionStorage.clear();
});

const completeWith = async (
  fetch: ReturnType<typeof saveByName>,
  files: { id: string; name: string; order: number }[],
) => {
  h.fetch = fetch;
  const callbacks = renderUploader();
  await act(async () => {});
  const uppy = h.instances[0];
  await act(async () => {
    await uppy.emit('complete', transloaditBatch(files));
  });
  return callbacks;
};

describe('useUppyUploader save-media NO_WORKSPACE handling', () => {
  it('confirms a fully saved batch without routing away', async () => {
    const fetch = saveByName((name) =>
      saveMediaResponse(200, savedMedia(`media-${name}`, name)),
    );

    const { onUploadSuccess } = await completeWith(fetch, [
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
      expect.objectContaining({ name: 'b.png' }),
    ]);
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.navigateToNoWorkspace).not.toHaveBeenCalled();
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('keeps the rows that persisted when another call loses the workspace', async () => {
    const fetch = saveByName((name) =>
      name === 'b.png'
        ? noWorkspaceResponse()
        : saveMediaResponse(200, savedMedia(`media-${name}`, name)),
    );

    const { onUploadSuccess } = await completeWith(fetch, [
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    // The persisted row reaches the host instead of being discarded with the
    // batch, and the refusal never enters the saved-file list.
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    // The redirect would hide a toast, so the persistent notice carries it.
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('routes to the no-workspace screen even when nothing persisted', async () => {
    const fetch = saveByName(() => noWorkspaceResponse());

    const { onUploadSuccess } = await completeWith(fetch, [
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('defers the redirect on every save so the batch can settle', async () => {
    const fetch = saveByName((name) =>
      saveMediaResponse(200, savedMedia(`media-${name}`, name)),
    );

    await completeWith(fetch, [{ id: 'file-1', name: 'a.png', order: 0 }]);

    const inits = saveInits(fetch);
    expect(inits).toHaveLength(1);
    expect(inits[0]).toMatchObject({
      method: 'POST',
      deferNoWorkspaceRedirect: true,
    });
  });

  it('holds the redirect for every request while the batch is in flight', async () => {
    const activeDuringSave: boolean[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return { json: async () => limits };
      }
      activeDuringSave.push(isNoWorkspaceBatchActive());
      const { name } = JSON.parse(String(init?.body));
      return name === 'b.png'
        ? noWorkspaceResponse()
        : saveMediaResponse(200, savedMedia(`media-${name}`, name));
    });

    await completeWith(fetch, [
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    // An app-wide poll's unmarked 403 is deferred too (the flag is active for
    // the whole batch), then released once the uploader owns the redirect.
    expect(activeDuringSave).toEqual([true, true]);
    expect(isNoWorkspaceBatchActive()).toBe(false);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
  });

  it('reports the rows already saved when the batch outlives its deferral', async () => {
    vi.useFakeTimers();
    let resolveStalled!: (value: ReturnType<typeof noWorkspaceResponse>) => void;
    const stalled = new Promise<ReturnType<typeof noWorkspaceResponse>>(
      (resolve) => {
        resolveStalled = resolve;
      },
    );
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return { json: async () => limits };
      }
      const { name } = JSON.parse(String(init?.body));
      if (name === 'b.png') {
        return stalled;
      }
      return saveMediaResponse(200, savedMedia(`media-${name}`, name));
    });

    h.fetch = fetch;
    const callbacks = renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    let completion!: Promise<unknown>;
    act(() => {
      completion = uppy.emit('complete', transloaditBatch([
        { id: 'file-1', name: 'a.png', order: 0 },
        { id: 'file-2', name: 'b.png', order: 1 },
      ]));
    });
    // Let a.png persist while b.png stays pending.
    await act(async () => {});

    // The batch overruns its bound while one save is still pending. The layout
    // is about to redirect and flushes the batch's notice flusher.
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);
    flushExpiredNoWorkspaceBatchNotices();
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    // The hung save may still commit server-side after the tab leaves, so the
    // flushed notice also tells the user that one save was unresolved.
    expect(readNoWorkspacePendingMedia()?.count).toBe(1);

    // The late settlement still routes, but does not report the row twice.
    resolveStalled(noWorkspaceResponse());
    await act(async () => {
      await completion;
    });
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(readNoWorkspacePendingMedia()).toBeNull();
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(callbacks.onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
  });

  it('marks a save that commits after the cap flush and does not double count it', async () => {
    vi.useFakeTimers();
    let resolveCommitted!: (value: ReturnType<typeof saveMediaResponse>) => void;
    const committed = new Promise<ReturnType<typeof saveMediaResponse>>(
      (resolve) => {
        resolveCommitted = resolve;
      },
    );
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return { json: async () => limits };
      }
      const { name } = JSON.parse(String(init?.body));
      if (name === 'b.png') {
        return committed;
      }
      return saveMediaResponse(200, savedMedia(`media-${name}`, name));
    });

    h.fetch = fetch;
    const callbacks = renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    let completion!: Promise<unknown>;
    act(() => {
      completion = uppy.emit('complete', transloaditBatch([
        { id: 'file-1', name: 'a.png', order: 0 },
        { id: 'file-2', name: 'b.png', order: 1 },
      ]));
    });
    await act(async () => {});
    // A poll saw the lost workspace; the cap flush is the last point at which
    // the client can leave a durable notice before the tab unloads.
    markNoWorkspaceRedirectPending();
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);
    flushExpiredNoWorkspaceBatchNotices();

    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(readNoWorkspacePendingMedia()?.count).toBe(1);

    // b.png commits after the flush. The saved delta is recorded once and the
    // uncertain notice no longer claims a save is outstanding.
    resolveCommitted(saveMediaResponse(200, savedMedia('media-b.png', 'b.png')));
    await act(async () => {
      await completion;
    });

    expect(readNoWorkspaceSavedMedia()?.count).toBe(2);
    expect(readNoWorkspacePendingMedia()).toBeNull();
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(callbacks.onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
      expect.objectContaining({ name: 'b.png' }),
    ]);
  });

  it('releases the batch when a save rejects so the redirect is not stuck', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return { json: async () => limits };
      }
      const { name } = JSON.parse(String(init?.body));
      if (name === 'b.png') {
        throw new Error('network down');
      }
      return saveMediaResponse(200, savedMedia(`media-${name}`, name));
    });

    const { onUploadSuccess } = await completeWith(fetch, [
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(isNoWorkspaceBatchActive()).toBe(false);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
  });

  it('routes when only another request saw the lost workspace', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') {
        return { json: async () => limits };
      }
      // Model the unread-count poll: its 403 is handled by the layout, which
      // records the pending redirect because this batch is still saving.
      markNoWorkspaceRedirectPending();
      return saveMediaResponse(200, savedMedia('media-a', 'a.png'));
    });

    const { onUploadSuccess } = await completeWith(fetch, [
      { id: 'file-1', name: 'a.png', order: 0 },
    ]);

    // Every save succeeded, but the workspace is gone; the batch stashes its
    // rows and owns the redirect the deferred poll never performed.
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(isNoWorkspaceBatchActive()).toBe(false);
  });

  it('records its rows when a poll saw the lost workspace during another batch', async () => {
    // A second media-save batch (another post editor or the Files uploader) is
    // still saving. A poll/other request already answered NO_WORKSPACE and the
    // layout recorded the deferred redirect.
    const otherBatch = beginNoWorkspaceBatch();
    try {
      markNoWorkspaceRedirectPending();

      const fetch = saveByName((name) =>
        saveMediaResponse(200, savedMedia(`media-${name}`, name)),
      );

      const { onUploadSuccess } = await completeWith(fetch, [
        { id: 'file-1', name: 'a.png', order: 0 },
      ]);

      expect(onUploadSuccess).toHaveBeenCalledWith([
        expect.objectContaining({ name: 'a.png' }),
      ]);
      // The other batch is still in flight, so this one must not unload the
      // tab before that batch can report its own rows.
      expect(h.navigateToNoWorkspace).not.toHaveBeenCalled();
      // Its persisted row still belongs in the notice, even though none of its
      // own save calls reported NO_WORKSPACE.
      expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    } finally {
      endNoWorkspaceBatch(undefined, otherBatch);
    }

    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });

  it('leaves the redirect to the last batch when another is in flight', async () => {
    const otherBatch = beginNoWorkspaceBatch();
    try {
      const fetch = saveByName((name) =>
        name === 'b.png'
          ? noWorkspaceResponse()
          : saveMediaResponse(200, savedMedia(`media-${name}`, name)),
      );

      await completeWith(fetch, [
        { id: 'file-1', name: 'a.png', order: 0 },
        { id: 'file-2', name: 'b.png', order: 1 },
      ]);

      // This batch stashed its row but must not unload the tab before the
      // other in-flight batch can report what it saved.
      expect(h.navigateToNoWorkspace).not.toHaveBeenCalled();
      expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    } finally {
      endNoWorkspaceBatch(undefined, otherBatch);
    }

    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });
});
