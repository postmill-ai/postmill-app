import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  saveRequests: [] as Array<{ resolve: (value: any) => void }>,
  locks: [] as boolean[],
  lockOwners: [] as string[],
  thumbnailsPending: false,
  clearThrows: false,
  assembly: null as any,
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    onceHandlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    currentUploads: Record<string, { fileIDs: string[] }> = {};
    counter = 0;
    uploadCounter = 0;

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    log() {}
    info() {}
    setState() {}
    clear() {
      if (h.clearThrows) {
        throw new Error(
          'The installed uploader plugin does not allow removing files during an upload.'
        );
      }
      this.files = {};
      this.currentUploads = {};
    }

    cancelAll() {}

    on(event: string, handler: (...args: any[]) => any) {
      const list = this.handlers.get(event) || [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }

    once(event: string, handler: (...args: any[]) => any) {
      const list = this.onceHandlers.get(event) || [];
      list.push(handler);
      this.onceHandlers.set(event, list);
      return this;
    }

    emit(event: string, ...args: any[]) {
      if (event === 'thumbnail:all-generated') h.thumbnailsPending = false;
      const handlers = this.handlers.get(event) || [];
      const onceHandlers = this.onceHandlers.get(event) || [];
      this.onceHandlers.delete(event);
      return Promise.all([
        ...handlers.map((handler) => handler(...args)),
        ...onceHandlers.map((handler) => handler(...args)),
      ]);
    }

    iteratePlugins(callback: (plugin: any) => void) {
      callback({
        id: 'ThumbnailGenerator',
        queueProcessing: h.thumbnailsPending,
      });
    }

    getPlugin(id: string) {
      if (id === 'Transloadit') {
        return { getAssembly: () => h.assembly };
      }
      return undefined;
    }

    getFiles() {
      return Object.values(this.files);
    }

    getFile(id: string) {
      return this.files[id];
    }

    getState() {
      return { files: this.files, info: [] as never[], currentUploads: this.currentUploads };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id, progress: { percentage: 0 } };
      this.files[id] = stored;
      this.emit('file-added', stored);
      return id;
    }

    startUpload(fileIDs: string[]) {
      const uploadID = `upload-${++this.uploadCounter}`;
      this.currentUploads[uploadID] = { fileIDs: [...fileIDs] };
      void this.emit(
        'upload',
        uploadID,
        fileIDs.map((id) => this.files[id])
      );
      return uploadID;
    }

    removeUpload(uploadID: string) {
      delete this.currentUploads[uploadID];
    }

    setFileState(id: string, state: any) {
      this.files[id] = { ...this.files[id], ...state };
    }

    removeFile(id: string) {
      const file = this.files[id];
      if (!file) return;
      delete this.files[id];
      this.emit('file-removed', file);
    }
  }

  return { default: FakeUppy, BasePlugin: class {} };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {
    prepareUpload() {}
  },
}));
vi.mock('@uppy/react', () => ({ Dashboard: (): null => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: h.transloadit,
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));
vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT: () => (_key: string, fallback?: string, vars?: Record<string, unknown>) => {
      const text = fallback || _key;
      if (!vars) return text;
      const values: Record<string, unknown> = { ...vars };
      const escapeValue =
        (values.interpolation as { escapeValue?: boolean } | undefined)
          ?.escapeValue !== false;
      delete values.interpolation;
      const escape = (value: string) =>
        escapeValue
          ? value
              .replaceAll('&', '&amp;')
              .replaceAll('<', '&lt;')
              .replaceAll('>', '&gt;')
              .replaceAll('"', '&quot;')
              .replaceAll("'", '&#39;')
              .replaceAll('/', '&#x2F;')
          : value;
      return Object.entries(values).reduce(
        (result, [name, value]) =>
          result.replaceAll(`{{${name}}}`, escape(String(value))),
        text
      );
    },
  })
);
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: (owner: string) => {
        if (!h.lockOwners.includes(owner)) {
          h.lockOwners.push(owner);
          h.locks.push(true);
        }
      },
      releaseLock: (owner: string) => {
        h.lockOwners = h.lockOwners.filter((id) => id !== owner);
        h.locks.push(h.lockOwners.length > 0);
      },
    }),
}));
vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: (): undefined => undefined,
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 10 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
};

const file = (name: string) => ({ name, size: 10, type: 'image/png' });

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null as null,
  type: 'image',
});

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const saveMediaWithFailures = (failedNames: string[]) =>
  vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') {
      return Promise.resolve(okResponse(limits));
    }
    if (url === '/files/save-media') {
      const { name } = JSON.parse(String(init?.body));
      if (failedNames.includes(name)) {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return Promise.resolve(okResponse(savedMedia(name)));
    }
    return Promise.resolve(okResponse({}));
  });

const transloaditComplete = (
  entries: Array<{ id: string; name: string; order?: number }>
) => ({
  successful: entries.map(({ id, order }, index) => ({
    id,
    meta: { addedOrder: String(order ?? index) },
    response: { body: {} },
  })),
  failed: [] as never[],
  transloadit: [
    {
      ok: 'ASSEMBLY_COMPLETE',
      results: {
        ':original': entries.map(({ name, order }, index) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: { addedOrder: String(order ?? index) },
        })),
      },
    },
  ],
});

const localComplete = (entries: Array<{ id: string; name: string }>) => ({
  successful: entries.map(({ id, name }) => ({
    id,
    meta: { addedOrder: '0' },
    response: { body: savedMedia(name) },
  })),
  failed: [] as never[],
});

const failedComplete = (id: string) => ({
  successful: [] as never[],
  failed: [{ id, meta: { addedOrder: '0' }, error: 'rejected' }],
});

const lastLock = () => h.locks[h.locks.length - 1];

const renderUploader = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
      ...props,
    })
  );
  return {
    uppy: h.instances[h.instances.length - 1],
    rerender: view.rerender,
    unmount: view.unmount,
    onUploadSuccess,
    onFileUploadSuccess,
    onEnd,
  };
};

const addFile = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile(file(name));
  });
  return id;
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.fetch = null;
  h.saveRequests = [];
  h.locks = [];
  h.lockOwners = [];
  h.thumbnailsPending = false;
  h.clearThrows = false;
  h.assembly = null;
  h.toast.mockClear();
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve(okResponse(limits));
    }
    if (url === '/files/save-media') {
      return new Promise((resolve) => {
        h.saveRequests.push({ resolve });
      });
    }
    return Promise.resolve(okResponse({}));
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader queued batch locking', () => {
  it('keeps the composer locked while a second Transloadit batch is queued during a save', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    let firstCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      firstCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: firstId, name: 'a.png' }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);
    expect(lastLock()).toBe(true);

    const secondId = addFile(uppy, 'b.png');
    expect(lastLock()).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('a.png')));
      await firstCompletion;
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(lastLock()).toBe(true);

    let secondCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      secondCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: secondId, name: 'b.png', order: 1 }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(2);
    expect(lastLock()).toBe(true);

    await act(async () => {
      h.saveRequests[1].resolve(okResponse(savedMedia('b.png')));
      await secondCompletion;
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(lastLock()).toBe(false);
  });

  it('keeps the composer locked while a second local batch is queued', async () => {
    h.transloadit = [];
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit(
        'complete',
        localComplete([{ id: firstId, name: 'a.png' }])
      );
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit(
        'complete',
        localComplete([{ id: secondId, name: 'b.png' }])
      );
    });

    expect(uppy.getState().files[secondId]).toBeUndefined();
    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(lastLock()).toBe(false);
  });

  it('keeps the lock until every overlapping save has settled', async () => {
    const { uppy } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    let firstCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      firstCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: firstId, name: 'a.png' }])
      );
      await Promise.resolve();
    });

    const secondId = addFile(uppy, 'b.png');
    let secondCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      secondCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: secondId, name: 'b.png', order: 1 }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(2);

    await act(async () => {
      h.saveRequests[1].resolve(okResponse(savedMedia('b.png')));
      await secondCompletion;
    });
    expect(lastLock()).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('a.png')));
      await firstCompletion;
    });
    expect(lastLock()).toBe(false);
  });

  it('does not release a newer uploader lock when a disposed uploader save finishes', async () => {
    const oldUploader = renderUploader();
    await act(async () => {});

    const oldId = addFile(oldUploader.uppy, 'old.png');
    let oldCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      oldCompletion = oldUploader.uppy.emit(
        'complete',
        transloaditComplete([{ id: oldId, name: 'old.png' }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);

    oldUploader.unmount();
    expect(lastLock()).toBe(false);

    const newerUploader = renderUploader();
    await act(async () => {});
    const newerId = addFile(newerUploader.uppy, 'newer.png');
    expect(lastLock()).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('old.png')));
      await oldCompletion;
    });

    expect(oldUploader.onUploadSuccess).not.toHaveBeenCalled();
    expect(newerUploader.uppy.getState().files[newerId]).toBeDefined();
    expect(lastLock()).toBe(true);
  });

  it('leaves a failed file visible for retry and releases the lock for its settled batch', async () => {
    h.transloadit = [];
    const { uppy, onFileUploadSuccess } = renderUploader({
      preserveFilesOnError: true,
    });
    await act(async () => {});

    const id = addFile(uppy, 'rejected.png');
    await act(async () => {
      await uppy.emit('complete', failedComplete(id));
    });

    expect(uppy.getState().files[id]).toBeDefined();
    expect(lastLock()).toBe(false);

    const stored = uppy.getState().files[id];
    await act(async () => {
      await uppy.emit('upload-retry', stored);
    });
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit('upload-success', stored, {
        body: savedMedia('rejected.png'),
      });
    });

    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-rejected.png' }),
      expect.objectContaining({ id })
    );
    expect(uppy.getState().files[id]).toBeUndefined();
    expect(lastLock()).toBe(false);
  });

  it('settles and saves a successful Transloadit per-file retry', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader({
      preserveFilesOnError: true,
    });
    await act(async () => {});

    const id = addFile(uppy, 'retried.png');
    await act(async () => {
      await uppy.emit('complete', failedComplete(id));
    });
    expect(lastLock()).toBe(false);
    expect(uppy.getState().files[id]).toBeDefined();

    const stored = uppy.getState().files[id];
    await act(async () => {
      await uppy.emit('upload-retry', stored);
    });
    expect(lastLock()).toBe(true);

    h.assembly = transloaditComplete([{ id, name: 'retried.png' }]).transloadit[0];

    await act(async () => {
      await uppy.emit('upload-success', stored, { body: {} });
    });
    // Transloadit is still encoding: the retry holds the lock until its
    // postprocessing finishes and the results are saved.
    expect(lastLock()).toBe(true);
    expect(h.saveRequests).toHaveLength(0);
    expect(onFileUploadSuccess).not.toHaveBeenCalled();

    let completion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      completion = uppy.emit('postprocess-complete', stored);
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);
    expect(lastLock()).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('retried.png')));
      await completion;
    });

    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-retried.png' }),
      expect.objectContaining({ id })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-retried.png' }),
    ]);
    expect(uppy.getState().files[id]).toBeUndefined();
    expect(lastLock()).toBe(false);
  });

  it('runs the combined completion callback for a saved Transloadit per-file retry', async () => {
    const onUploadFinished = vi.fn();
    const { uppy, onUploadSuccess } = renderUploader({
      preserveFilesOnError: true,
      onUploadFinished,
    });
    await act(async () => {});

    const id = addFile(uppy, 'retried.png');
    await act(async () => {
      await uppy.emit('complete', failedComplete(id));
    });
    expect(lastLock()).toBe(false);

    const stored = uppy.getState().files[id];
    await act(async () => {
      await uppy.emit('upload-retry', stored);
    });
    h.assembly = transloaditComplete([{ id, name: 'retried.png' }]).transloadit[0];

    let completion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      completion = uppy.emit('postprocess-complete', stored);
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('retried.png')));
      await completion;
    });

    expect(onUploadFinished).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'media-retried.png' })],
      []
    );
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(uppy.getState().files[id]).toBeUndefined();
    expect(lastLock()).toBe(false);
  });

  it('releases the lock when a Transloadit per-file retry fails encoding', async () => {
    const { uppy, onFileUploadSuccess } = renderUploader({
      preserveFilesOnError: true,
    });
    await act(async () => {});

    const id = addFile(uppy, 'retried.png');
    await act(async () => {
      await uppy.emit('complete', failedComplete(id));
    });
    expect(lastLock()).toBe(false);

    const stored = uppy.getState().files[id];
    await act(async () => {
      await uppy.emit('upload-retry', stored);
    });
    expect(lastLock()).toBe(true);

    h.assembly = { ok: 'ASSEMBLY_ERROR', results: {} };
    await act(async () => {
      await uppy.emit('postprocess-complete', stored);
    });

    expect(uppy.getState().files[id]).toBeDefined();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.saveRequests).toHaveLength(0);
    expect(lastLock()).toBe(false);
  });

  it('releases the lock when a preserved file fails its retry', async () => {
    h.transloadit = [];
    const { uppy } = renderUploader({ preserveFilesOnError: true });
    await act(async () => {});

    const id = addFile(uppy, 'retry.png');
    await act(async () => {
      await uppy.emit('complete', failedComplete(id));
    });
    expect(lastLock()).toBe(false);

    const stored = uppy.getState().files[id];
    await act(async () => {
      await uppy.emit('upload-retry', stored);
    });
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit('upload-error', stored, new Error('rejected'), undefined);
    });

    expect(uppy.getState().files[id]).toBeDefined();
    expect(lastLock()).toBe(false);
  });

  it('releases the lock after a successful file is removed following thumbnail cleanup', async () => {
    h.transloadit = [];
    const { uppy } = renderUploader({ preserveFilesOnError: true });
    await act(async () => {});

    const id = addFile(uppy, 'first.png');
    h.thumbnailsPending = true;

    await act(async () => {
      await uppy.emit(
        'complete',
        localComplete([{ id, name: 'first.png' }])
      );
    });

    expect(uppy.getState().files[id]).toBeDefined();
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit('thumbnail:all-generated');
    });

    expect(uppy.getState().files[id]).toBeUndefined();
    expect(lastLock()).toBe(false);
  });

  it('keeps onEnd pending while a second Transloadit batch is queued during a save', async () => {
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    let firstCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      firstCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: firstId, name: 'a.png' }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);
    expect(onEnd).not.toHaveBeenCalled();

    const secondId = addFile(uppy, 'b.png');
    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('a.png')));
      await firstCompletion;
    });
    expect(onEnd).not.toHaveBeenCalled();

    let secondCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      secondCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: secondId, name: 'b.png', order: 1 }])
      );
      await Promise.resolve();
    });
    expect(onEnd).not.toHaveBeenCalled();

    await act(async () => {
      h.saveRequests[1].resolve(okResponse(savedMedia('b.png')));
      await secondCompletion;
    });
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('keeps onEnd pending while a second local batch is queued', async () => {
    h.transloadit = [];
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');

    await act(async () => {
      await uppy.emit('complete', localComplete([{ id: firstId, name: 'a.png' }]));
    });
    expect(onEnd).not.toHaveBeenCalled();

    await act(async () => {
      await uppy.emit('complete', localComplete([{ id: secondId, name: 'b.png' }]));
    });
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('keeps onEnd pending until every overlapping save has settled', async () => {
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    let firstCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      firstCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: firstId, name: 'a.png' }])
      );
      await Promise.resolve();
    });

    const secondId = addFile(uppy, 'b.png');
    let secondCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      secondCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: secondId, name: 'b.png', order: 1 }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(2);

    await act(async () => {
      h.saveRequests[1].resolve(okResponse(savedMedia('b.png')));
      await secondCompletion;
    });
    expect(onEnd).not.toHaveBeenCalled();

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('a.png')));
      await firstCompletion;
    });
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('keeps the lock and loading state when the error clear is refused while a second batch is queued', async () => {
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    const failedId = addFile(uppy, 'failed.png');
    const queuedId = addFile(uppy, 'queued.png');
    expect(lastLock()).toBe(true);

    // With Transloadit driving the upload, `clear()` refuses to remove files
    // while the assembly upload is in flight. The queued batch therefore stays
    // in Uppy even though the error handler asked for a queue reset.
    h.clearThrows = true;
    act(() => uppy.setFileState(failedId, { error: 'Could not upload failed.png' }));
    await act(async () => {
      await uppy.emit('error', new Error('Could not upload failed.png'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(uppy.getState().files[failedId]).toBeDefined();
    expect(uppy.getState().files[queuedId]).toBeDefined();
    expect(lastLock()).toBe(true);
    expect(onEnd).not.toHaveBeenCalled();

    let completion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      completion = uppy.emit(
        'complete',
        transloaditComplete([{ id: queuedId, name: 'queued.png', order: 1 }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);
    expect(lastLock()).toBe(true);
    expect(onEnd).not.toHaveBeenCalled();

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('queued.png')));
      await completion;
    });

    expect(lastLock()).toBe(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('does not settle a completed batch awaiting thumbnails when an unrelated error arrives', async () => {
    h.transloadit = [];
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    const completedId = addFile(uppy, 'done.png');
    h.thumbnailsPending = true;
    const completedUpload = uppy.startUpload([completedId]);
    // Uppy removes the run from `currentUploads` before emitting `complete`.
    uppy.removeUpload(completedUpload);
    await act(async () => {
      await uppy.emit(
        'complete',
        localComplete([{ id: completedId, name: 'done.png' }])
      );
    });
    expect(uppy.getState().files[completedId]).toBeDefined();
    expect(lastLock()).toBe(true);

    const inFlightId = addFile(uppy, 'in-flight.png');
    uppy.startUpload([inFlightId]);

    // The completed batch is still waiting for thumbnail cleanup. An unrelated
    // batch-level error must not settle it just because it is not in a live run.
    h.clearThrows = true;
    await act(async () => {
      await uppy.emit('error', new Error('Batch rejected'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(uppy.getState().files[completedId]).toBeDefined();
    expect(lastLock()).toBe(true);

    let inFlightCompletion: Promise<unknown> = Promise.resolve();
    h.thumbnailsPending = false;
    await act(async () => {
      inFlightCompletion = uppy.emit(
        'complete',
        localComplete([{ id: inFlightId, name: 'in-flight.png' }])
      );
      await inFlightCompletion;
    });

    // The completed batch still holds the lock until its thumbnail cleanup runs.
    expect(uppy.getState().files[completedId]).toBeDefined();
    expect(lastLock()).toBe(true);
    expect(onEnd).not.toHaveBeenCalled();

    await act(async () => {
      await uppy.emit('thumbnail:all-generated');
    });

    expect(uppy.getState().files[completedId]).toBeUndefined();
    expect(lastLock()).toBe(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('releases the lock when a batch-level error aborts a mixed batch during another upload', async () => {
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    const inFlightId = addFile(uppy, 'in-flight.png');
    uppy.startUpload([inFlightId]);
    expect(lastLock()).toBe(true);

    // A second, mixed batch starts and its pre-upload validation rejects the
    // unsupported file. Transloadit cannot cancel individual files, so the
    // rejection aborts the run with a global error and no per-file `.error`
    // flags.
    const abortedIds = [addFile(uppy, 'good.png'), addFile(uppy, 'bad.xyz')];
    const abortedUpload = uppy.startUpload(abortedIds);
    uppy.removeUpload(abortedUpload);

    // A file added after the rejection but before auto-proceed registers its
    // run must not be mistaken for part of the aborted batch.
    const justAddedId = addFile(uppy, 'just-added.png');

    h.clearThrows = true;
    await act(async () => {
      await uppy.emit('error', new Error('Batch rejected'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(uppy.getState().files[inFlightId]).toBeDefined();
    expect(uppy.getState().files[abortedIds[0]]).toBeDefined();
    expect(uppy.getState().files[justAddedId]).toBeDefined();
    expect(lastLock()).toBe(true);
    expect(onEnd).not.toHaveBeenCalled();

    let inFlightCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      inFlightCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: inFlightId, name: 'in-flight.png' }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('in-flight.png')));
      await inFlightCompletion;
    });

    // The aborted batch has settled, but the just-added file still holds the
    // lock until its own run starts and completes.
    expect(lastLock()).toBe(true);
    expect(onEnd).not.toHaveBeenCalled();

    uppy.startUpload([justAddedId]);
    let justAddedCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      justAddedCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: justAddedId, name: 'just-added.png', order: 1 }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(2);

    await act(async () => {
      h.saveRequests[1].resolve(okResponse(savedMedia('just-added.png')));
      await justAddedCompletion;
    });

    expect(lastLock()).toBe(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
  it('delivers the rows that saved and warns when a save-media request rejects', async () => {
    h.fetch = saveMediaWithFailures(['b.png']);
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          { id: firstId, name: 'a.png' },
          { id: secondId, name: 'b.png', order: 1 },
        ])
      );
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(lastLock()).toBe(false);
  });

  it('still warns about the failed files when the host success callback throws', async () => {
    h.fetch = saveMediaWithFailures(['b.png']);
    const onUploadSuccess = vi.fn(() => {
      throw new Error('host callback failed');
    });
    const { uppy } = renderUploader({ onUploadSuccess });
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');
    let completionError: unknown;
    await act(async () => {
      try {
        await uppy.emit(
          'complete',
          transloaditComplete([
            { id: firstId, name: 'a.png' },
            { id: secondId, name: 'b.png', order: 1 },
          ])
        );
      } catch (error) {
        completionError = error;
      }
    });

    expect(completionError).toBeInstanceOf(Error);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(lastLock()).toBe(false);
  });

  it('keeps the save-failure warning visible after per-file success toasts', async () => {
    h.fetch = saveMediaWithFailures(['b.png']);
    const { uppy } = renderUploader({
      onFileUploadSuccess: (savedFile: any) => {
        h.toast(`Uploaded ${savedFile.originalName}.`, 'success');
      },
    });
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          { id: firstId, name: 'a.png' },
          { id: secondId, name: 'b.png', order: 1 },
        ])
      );
    });

    expect(h.toast).toHaveBeenCalledWith('Uploaded a.png.', 'success');
    // The toaster only paints the latest message, so the warning has to be
    // the last toast: otherwise the per-file success text hides the failure.
    expect(h.toast.mock.calls.at(-1)).toEqual([
      'Saved 1 of 2 files. Could not save: b.png',
      'warning',
    ]);
  });

  it('shows failed file names literally instead of HTML-escaped', async () => {
    h.fetch = saveMediaWithFailures(["John's & co.png"]);
    const { uppy } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, "John's & co.png");
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          { id: firstId, name: 'a.png' },
          { id: secondId, name: "John's & co.png", order: 1 },
        ])
      );
    });

    expect(h.toast).toHaveBeenCalledWith(
      "Saved 1 of 2 files. Could not save: John's & co.png",
      'warning'
    );
  });

});
