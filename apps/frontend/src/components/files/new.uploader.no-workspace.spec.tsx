import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS,
  beginNoWorkspaceSaveBatch,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceSaveBatch,
  flushExpiredNoWorkspaceBatchNotices,
  isNoWorkspaceBatchActive,
  isNoWorkspaceSaveBatchActive,
  markNoWorkspaceRedirectPending,
  readNoWorkspacePendingMedia,
  readNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
  lockOwners: [] as string[],
  toast: vi.fn(),
  navigateToNoWorkspace: vi.fn(),
  pluginArgs: [] as any[],
}));

vi.mock('@uppy/core', () => {
  class BasePlugin {}

  class Uppy {
    files: Record<string, any> = {};
    currentUploads: Record<string, any> = {};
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
      return {
        files: this.files,
        currentUploads: this.currentUploads,
        info: [],
      };
    }

    clear() {
      this.files = {};
    }

    cancelAll() {}

    iteratePlugins() {}

    once() {}

    getPlugin() { return undefined; }

    info() {}

    log() {}

    setState() {}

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
  getUppyUploadPlugin: (...args: any[]) => {
    h.pluginArgs = args;
    return { plugin: class Plugin {}, options: {} };
  },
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
    selector({
      acquireLock: (owner: string) => {
        if (!h.lockOwners.includes(owner)) h.lockOwners.push(owner);
      },
      releaseLock: (owner: string) => {
        h.lockOwners = h.lockOwners.filter((id) => id !== owner);
        if (h.lockOwners.length === 0) h.setLocked(false);
      },
    }),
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

const saveMediaResponse = (status: number, body: Record<string, unknown>): any => {
  const res = {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
  res.clone = () => saveMediaResponse(status, body);
  return res;
};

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

const renderUploader = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
      ...props,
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
  h.lockOwners = [];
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
  while (isNoWorkspaceSaveBatchActive()) {
    endNoWorkspaceSaveBatch();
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
      activeDuringSave.push(isNoWorkspaceSaveBatchActive());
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
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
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

    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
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
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('records its rows when a poll saw the lost workspace during another batch', async () => {
    // A second media-save batch (another post editor or the Files uploader) is
    // still saving. A poll/other request already answered NO_WORKSPACE and the
    // layout recorded the deferred redirect.
    beginNoWorkspaceSaveBatch();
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
      endNoWorkspaceSaveBatch();
    }

    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });

  it('clears the pending notice when an expired batch settles late', async () => {
    vi.useFakeTimers();
    try {
      let resolveLate!: (value: any) => void;
      const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/files/limits') {
          return { json: async () => limits };
        }
        const { name } = JSON.parse(String(init?.body));
        if (name === 'b.png') {
          return new Promise((resolve) => {
            resolveLate = resolve;
          });
        }
        return saveMediaResponse(200, savedMedia(`media-${name}`, name));
      });
      h.fetch = fetch;
      const callbacks = renderUploader();
      await act(async () => {});
      const uppy = h.instances[0];

      let completion: Promise<unknown> | undefined;
      await act(async () => {
        completion = uppy.emit(
          'complete',
          transloaditBatch([
            { id: 'file-1', name: 'a.png', order: 0 },
            { id: 'file-2', name: 'b.png', order: 1 },
          ]),
        );
        await vi.advanceTimersByTimeAsync(0);
      });

      vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
      expect(isNoWorkspaceBatchActive()).toBe(false);
      flushExpiredNoWorkspaceBatchNotices();
      expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
      expect(readNoWorkspacePendingMedia()?.count).toBe(1);

      await act(async () => {
        resolveLate(saveMediaResponse(200, savedMedia('media-b.png', 'b.png')));
        await completion;
      });

      expect(readNoWorkspacePendingMedia()).toBeNull();
      expect(callbacks.onUploadSuccess).toHaveBeenCalledWith([
        expect.objectContaining({ name: 'a.png' }),
        expect.objectContaining({ name: 'b.png' }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the redirect to the last batch when another is in flight', async () => {
    beginNoWorkspaceSaveBatch();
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
      endNoWorkspaceSaveBatch();
    }

    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });
});

const noWorkspaceXhr = () =>
  ({
    status: 403,
    responseText: JSON.stringify({
      statusCode: 403,
      error: 'NO_WORKSPACE',
      message: 'Your account is not a member of an active workspace',
    }),
  }) as unknown as XMLHttpRequest;

const otherForbiddenXhr = () =>
  ({
    status: 403,
    responseText: JSON.stringify({ error: 'FORBIDDEN' }),
  }) as unknown as XMLHttpRequest;

const localResultFile = (id: string, name: string, order: number) => ({
  id,
  name,
  meta: { addedOrder: String(order) },
  response: { body: savedMedia(`media-${id}`, name) },
});

const renderLocalUploader = async (props: Record<string, unknown> = {}) => {
  h.transloadit = [];
  const callbacks = renderUploader(props);
  await act(async () => {});
  return { uppy: h.instances[h.instances.length - 1], ...callbacks };
};

const emitLocalUploadSuccess = async (
  uppy: any,
  file: ReturnType<typeof localResultFile>,
) => {
  uppy.files[file.id] = {
    id: file.id,
    name: file.name,
    meta: file.meta,
    progress: {},
  };
  await act(async () => {
    await uppy.emit('upload-success', uppy.files[file.id], {
      status: 200,
      body: file.response.body,
    });
  });
};

describe('useUppyUploader local upload NO_WORKSPACE handling', () => {
  it('defers other requests for the whole local batch', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    await act(async () => {
      await uppy.emit('complete', {
        successful: [localResultFile('file-1', 'a.png', 0)],
        failed: [],
        transloadit: [],
      });
    });

    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.navigateToNoWorkspace).not.toHaveBeenCalled();
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('reports the files that stored when the upload itself loses the workspace', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();
    const stored = localResultFile('file-1', 'a.png', 0);

    await act(async () => {
      await uppy.emit('upload-start');
    });
    await emitLocalUploadSuccess(uppy, stored);
    await act(async () => {
      await uppy.emit(
        'upload-error',
        { id: 'file-2', name: 'b.png' },
        new Error('Forbidden'),
        noWorkspaceXhr(),
      );
    });

    // The batch is not over: a sibling request may still be storing its row,
    // so nothing is reported and the deferral stays armed until it settles.
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.navigateToNoWorkspace).not.toHaveBeenCalled();
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    await act(async () => {
      await uppy.emit('complete', {
        successful: [stored],
        failed: [],
        transloadit: [],
      });
    });

    // The row that already stored is handed to the host and named in the
    // notice instead of being left as a passive Files row.
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('reports a row whose success lands after the upload lost the workspace', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    // One request answers NO_WORKSPACE first...
    await act(async () => {
      await uppy.emit(
        'upload-error',
        { id: 'file-2', name: 'b.png' },
        new Error('Forbidden'),
        noWorkspaceXhr(),
      );
    });
    // ...while a sibling request was already accepted and stores its row after
    // the error. Reporting at the error would miss this row.
    const stored = localResultFile('file-1', 'a.png', 0);
    await emitLocalUploadSuccess(uppy, stored);
    expect(onUploadSuccess).not.toHaveBeenCalled();

    await act(async () => {
      await uppy.emit('complete', {
        successful: [stored],
        failed: [],
        transloadit: [],
      });
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
  });

  it('does not report a row twice when an earlier upload already completed', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();
    const first = localResultFile('file-1', 'a.png', 0);

    await act(async () => {
      await uppy.emit('upload-start');
    });
    await emitLocalUploadSuccess(uppy, first);
    // A concurrent upload (autoProceed creates one per add) is still running,
    // so the batch does not end with this completion.
    uppy.currentUploads = { 'upload-2': { fileIDs: ['file-2'] } };
    await act(async () => {
      await uppy.emit('complete', {
        successful: [first],
        failed: [],
        transloadit: [],
      });
    });
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);

    const second = localResultFile('file-2', 'b.png', 1);
    await emitLocalUploadSuccess(uppy, second);
    await act(async () => {
      await uppy.emit(
        'upload-error',
        { id: 'file-3', name: 'c.png' },
        new Error('Forbidden'),
        noWorkspaceXhr(),
      );
    });
    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit('complete', {
        successful: [second],
        failed: [],
        transloadit: [],
      });
    });

    // The first row was already handed to the host; only the row that stored
    // after the loss is reported, but both count in the notice because the
    // composer state is about to be unloaded.
    expect(onUploadSuccess).toHaveBeenLastCalledWith([
      expect.objectContaining({ name: 'b.png' }),
    ]);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(2);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
  });

  it('reports the stored files in the order the user added them', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    // Concurrent XHRs finish out of order; the host still gets composer order.
    await emitLocalUploadSuccess(
      uppy,
      localResultFile('file-2', 'b.png', 1),
    );
    await emitLocalUploadSuccess(
      uppy,
      localResultFile('file-1', 'a.png', 0),
    );
    await act(async () => {
      await uppy.emit(
        'upload-error',
        { id: 'file-3', name: 'c.png' },
        new Error('Forbidden'),
        noWorkspaceXhr(),
      );
    });
    await act(async () => {
      await uppy.emit('complete', {
        successful: [
          localResultFile('file-2', 'b.png', 1),
          localResultFile('file-1', 'a.png', 0),
        ],
        failed: [],
        transloadit: [],
      });
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
      expect.objectContaining({ name: 'b.png' }),
    ]);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
  });

  it('routes without a notice when no local file stored', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    await act(async () => {
      await uppy.emit(
        'upload-error',
        { id: 'file-1', name: 'a.png' },
        new Error('Forbidden'),
        noWorkspaceXhr(),
      );
    });
    expect(h.navigateToNoWorkspace).not.toHaveBeenCalled();

    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [],
        transloadit: [],
      });
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()).toBeNull();
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('keeps the batch when Uppy raises its error event for a lost workspace', async () => {
    const { uppy } = await renderLocalUploader();
    uppy.files['file-1'] = { id: 'file-1', name: 'a.png', meta: {}, progress: {} };

    await act(async () => {
      await uppy.emit('upload-start');
    });
    // XHRUpload calls onAfterResponse before it emits `error`; the uploader
    // records the revoked workspace there so the error handler does not clear
    // the file metadata a sibling's late success still needs.
    h.pluginArgs[4].onAfterResponse(noWorkspaceXhr());
    await act(async () => {
      await uppy.emit('error', new Error('Failed to upload b.png'));
    });

    expect(uppy.files['file-1']).toBeDefined();
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);
  });

  it('renews the deferral while a long local upload still makes progress', async () => {
    vi.useFakeTimers();
    try {
      const { uppy, onUploadSuccess } = await renderLocalUploader();

      await act(async () => {
        await uppy.emit('upload-start');
      });
      expect(isNoWorkspaceSaveBatchActive()).toBe(true);

      // Two progress signals, each just inside the cap, carry the batch past
      // it: a 1 GB video may legitimately take minutes to upload.
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS - 1000);
      await act(async () => {
        await uppy.emit(
          'upload-progress',
          { id: 'file-1', name: 'a.png' },
          { bytesUploaded: 1, bytesTotal: 2 },
        );
      });
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS - 1000);

      // Past the original cap, but the upload is still moving bytes, so a
      // poll's NO_WORKSPACE redirect stays deferred until the batch settles.
      expect(isNoWorkspaceSaveBatchActive()).toBe(true);

      await act(async () => {
        await uppy.emit('complete', {
          successful: [localResultFile('file-1', 'a.png', 0)],
          failed: [],
          transloadit: [],
        });
      });
      expect(isNoWorkspaceSaveBatchActive()).toBe(false);
      expect(onUploadSuccess).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes when only a poll saw the lost workspace during the upload', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    // The app-wide poll answered NO_WORKSPACE while the upload was in flight;
    // the layout recorded the deferred redirect because the batch was active.
    markNoWorkspaceRedirectPending();
    await emitLocalUploadSuccess(
      uppy,
      localResultFile('file-1', 'a.png', 0),
    );
    await act(async () => {
      await uppy.emit('complete', {
        successful: [localResultFile('file-1', 'a.png', 0)],
        failed: [],
        transloadit: [],
      });
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('does not send a lost-workspace upload four times', async () => {
    await renderLocalUploader();

    const localOptions = h.pluginArgs[4];
    expect(h.pluginArgs[0]).toBe('local');
    expect(localOptions.shouldRetry(noWorkspaceXhr())).toBe(false);
    // Other failures keep Uppy's default retry behaviour.
    expect(localOptions.shouldRetry(otherForbiddenXhr())).toBe(true);
    expect(
      localOptions.shouldRetry({
        status: 500,
        responseText: '{}',
      } as unknown as XMLHttpRequest),
    ).toBe(true);
  });

  it('hands the retry hook to XHRUpload', async () => {
    const actual = await vi.importActual<
      typeof import('@postmill-ai/react/helpers/uppy.upload')
    >('@postmill-ai/react/helpers/uppy.upload');
    const onAfterResponse = vi.fn();
    const configured = actual.getUppyUploadPlugin(
      'local',
      null,
      'http://backend.test',
      [],
      { shouldRetry: (xhr) => xhr.status !== 403, onAfterResponse },
    ) as any;

    expect(configured.options.shouldRetry({ status: 403 })).toBe(false);
    expect(configured.options.shouldRetry({ status: 500 })).toBe(true);
    configured.options.onAfterResponse({ status: 403 });
    expect(onAfterResponse).toHaveBeenCalledWith({ status: 403 });
  });

  it('releases the deferral when the batch ends without completing', async () => {
    const { uppy } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    // A cancelled batch never emits `complete`; the marker must not survive it.
    await act(async () => {
      await uppy.emit('cancel-all');
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);

    // The next batch still gets its own deferral.
    await act(async () => {
      await uppy.emit('upload-start');
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    await act(async () => {
      await uppy.emit('error', new Error('upload failed'));
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('keeps the deferral when one overlapping run errors while a sibling is active', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    uppy.currentUploads = {
      'upload-1': { fileIDs: ['file-1'] },
      'upload-2': { fileIDs: ['file-2'] },
    };
    uppy.files['file-1'] = {
      id: 'file-1',
      name: 'a.png',
      meta: { addedOrder: '0' },
      error: 'Upload failed',
      progress: { uploadStarted: 1 },
    };

    // An ordinary failure in one of two concurrent local runs must not drop
    // the shared deferral while the sibling run is still active.
    await act(async () => {
      await uppy.emit('error', new Error('Upload failed'));
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    // The failed run settles on its own; the sibling still keeps the batch.
    uppy.currentUploads = { 'upload-2': { fileIDs: ['file-2'] } };
    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [uppy.files['file-1']],
        transloadit: [],
      });
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    // The workspace is revoked while the sibling is still uploading. Its row
    // may already be stored, so the deferral must hold until it settles.
    const stored = localResultFile('file-2', 'b.png', 1);
    await emitLocalUploadSuccess(uppy, stored);
    await act(async () => {
      await uppy.emit(
        'upload-error',
        { id: 'file-2', name: 'b.png' },
        new Error('Forbidden'),
        noWorkspaceXhr(),
      );
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.navigateToNoWorkspace).not.toHaveBeenCalled();

    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit('complete', {
        successful: [stored],
        failed: [],
        transloadit: [],
      });
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'b.png' }),
    ]);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('keeps the deferral for a queued run before it enters currentUploads', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    // autoProceed has scheduled a second run for this file, but its timer has
    // not created the `currentUploads` entry yet.
    const queued = {
      id: 'file-2',
      name: 'b.png',
      type: 'image/png',
      size: 100,
      meta: {},
      progress: { uploadStarted: null, uploadComplete: false },
    };
    uppy.files['file-2'] = queued;
    await act(async () => {
      await uppy.emit('file-added', queued);
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    await act(async () => {
      await uppy.emit('complete', {
        successful: [localResultFile('file-1', 'a.png', 0)],
        failed: [],
        transloadit: [],
      });
    });
    // The first run is done, but the queued run still has to upload.
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    queued.progress.uploadStarted = 123;
    uppy.currentUploads = { 'upload-2': { fileIDs: ['file-2'] } };
    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit('complete', {
        successful: [localResultFile('file-2', 'b.png', 1)],
        failed: [],
        transloadit: [],
      });
    });

    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
    expect(onUploadSuccess).toHaveBeenCalled();
  });

  it('releases the deferral when a single-file retry fails', async () => {
    const { uppy } = await renderLocalUploader({
      preserveFilesOnError: true,
    });
    const failed = {
      id: 'file-1',
      name: 'a.png',
      meta: { addedOrder: '0' },
      progress: { uploadStarted: 1 },
    };
    uppy.files['file-1'] = failed;

    await act(async () => {
      await uppy.emit('upload-start');
    });
    await act(async () => {
      await uppy.emit('upload-retry', failed);
    });
    uppy.currentUploads = { 'upload-retry': { fileIDs: ['file-1'] } };

    // Uppy re-emits the error while the retry run is still in currentUploads,
    // so the synchronous guard must keep the deferral.
    await act(async () => {
      await uppy.emit('error', new Error('Upload failed'));
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    // The retry's upload-error settles the file and no complete event follows;
    // once the run has left currentUploads the batch must be released.
    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit(
        'upload-error',
        failed,
        new Error('Upload failed'),
        {
          status: 400,
          responseText: JSON.stringify({ message: 'Upload failed' }),
        },
      );
    });
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('routes when a failed single-file retry answers NO_WORKSPACE', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader({
      preserveFilesOnError: true,
    });
    const failed = {
      id: 'file-1',
      name: 'a.png',
      meta: { addedOrder: '0' },
      progress: { uploadStarted: 1 },
    };
    uppy.files['file-1'] = failed;

    await act(async () => {
      await uppy.emit('upload-start');
    });
    await act(async () => {
      await uppy.emit('upload-retry', failed);
    });
    uppy.currentUploads = { 'upload-retry': { fileIDs: ['file-1'] } };

    // The retry run is still in currentUploads when XHRUpload reports the
    // revoked workspace, and no complete event follows the single-file retry.
    await act(async () => {
      await uppy.emit(
        'upload-error',
        failed,
        new Error('Forbidden'),
        noWorkspaceXhr(),
      );
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
  });

  it('reports a successful single-file retry once when the workspace was lost', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader({
      preserveFilesOnError: true,
    });
    const retried = {
      id: 'file-1',
      name: 'a.png',
      meta: { addedOrder: '0' },
      progress: { uploadStarted: 1 },
    };
    uppy.files['file-1'] = retried;

    await act(async () => {
      await uppy.emit('upload-start');
    });
    await act(async () => {
      await uppy.emit('upload-retry', retried);
    });
    uppy.currentUploads = { 'upload-retry': { fileIDs: ['file-1'] } };
    // A poll saw NO_WORKSPACE while the retry was in flight.
    markNoWorkspaceRedirectPending();

    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit('upload-success', retried, {
        status: 200,
        body: savedMedia('media-1', 'a.png'),
      });
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(h.navigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('releases the deferral when a single-file retry succeeds', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader({
      preserveFilesOnError: true,
    });
    const retried = {
      id: 'file-1',
      name: 'a.png',
      meta: { addedOrder: '0' },
      progress: { uploadStarted: 1 },
    };
    uppy.files['file-1'] = retried;

    await act(async () => {
      await uppy.emit('upload-start');
    });
    await act(async () => {
      await uppy.emit('upload-retry', retried);
    });
    uppy.currentUploads = { 'upload-retry': { fileIDs: ['file-1'] } };

    // A single-file retryUpload emits upload-success but no complete; Uppy
    // removes its finished run from currentUploads, then the batch releases.
    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit('upload-success', retried, {
        status: 200,
        body: savedMedia('media-1', 'a.png'),
      });
    });

    expect(onUploadSuccess).toHaveBeenLastCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('keeps the deferral while another local upload is still running', async () => {
    const { uppy, onUploadSuccess } = await renderLocalUploader();

    await act(async () => {
      await uppy.emit('upload-start');
    });
    uppy.currentUploads = { 'upload-2': { fileIDs: ['file-2'] } };
    await act(async () => {
      await uppy.emit('complete', {
        successful: [localResultFile('file-1', 'a.png', 0)],
        failed: [],
        transloadit: [],
      });
    });

    // The first upload finished, but the batch is not over.
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit('complete', {
        successful: [localResultFile('file-2', 'b.png', 1)],
        failed: [],
        transloadit: [],
      });
    });

    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
  });
});
