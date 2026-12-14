import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Minimal in-memory Uppy: the hook only needs its event bus, file map, and the
// handful of methods it calls. One fake per uploader instance lets a test keep
// two batches in flight and settle their save-media requests independently.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  saveRequests: [] as Array<{ resolve: (value: any) => void }>,
  locked: false,
  thumbnailPending: false,
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    onceHandlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    counter = 0;

    constructor() {
      h.instances.push(this);
    }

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
      const once = this.onceHandlers.get(event) || [];
      this.onceHandlers.delete(event);
      return Promise.all([
        ...(this.handlers.get(event) || []).map((handler) => handler(...args)),
        ...once.map((handler) => handler(...args)),
      ]);
    }

    iteratePlugins(callback: (plugin: { id: string; queueProcessing?: boolean }) => void) {
      if (h.thumbnailPending) {
        callback({ id: 'ThumbnailGenerator', queueProcessing: true });
      }
    }

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    setFileState(id: string, state: Record<string, any>) {
      if (!this.files[id]) return;
      this.files[id] = { ...this.files[id], ...state };
    }
    log() {}
    info() {}
    setState(state: Record<string, any>) {
      Object.assign(this, state);
    }

    getFile(id: string) {
      return this.files[id];
    }

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id };
      this.files[id] = stored;
      this.emit('file-added', stored);
      return id;
    }

    removeFile(id: string) {
      if (!this.files[id]) return;
      const removed = this.files[id];
      delete this.files[id];
      this.emit('file-removed', removed);
    }

    clear() {
      this.files = {};
    }
  }

  return { default: FakeUppy, BasePlugin: class {} };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {
    prepareUpload() {}
  },
}));
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: () => {},
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: h.transloadit,
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      setLocked: (locked: boolean) => {
        h.locked = locked;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const file = (name: string) => ({ name, size: 10, type: 'image/png' });

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
});

const transloaditComplete = (id: string, name: string, order: number) => ({
  successful: [
    { id, meta: { addedOrder: String(order) }, response: { body: {} } },
  ],
  failed: [],
  transloadit: [
    {
      results: {
        ':original': [
          {
            url: `https://cdn.test/${name}`,
            name,
            user_meta: { addedOrder: String(order) },
          },
        ],
      },
    },
  ],
});

const renderUploader = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onFileUploadError = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onFileUploadError,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
      ...props,
    })
  );
  return { uppy: h.instances[0], onUploadSuccess, onFileUploadSuccess, onEnd };
};

const addFile = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile(file(name));
  });
  return id;
};

const finishTransloaditBatch = (
  uppy: any,
  id: string,
  name: string,
  order: number
) => {
  let completion: Promise<unknown> = Promise.resolve();
  // The handler runs synchronously up to its pending /files/save-media fetch.
  act(() => {
    completion = uppy.emit('complete', transloaditComplete(id, name, order));
  });
  return completion;
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.saveRequests = [];
  h.locked = false;
  h.thumbnailPending = false;
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve({ json: async () => ({}) });
    }
    if (url === '/files/save-media') {
      return new Promise((resolve) => {
        h.saveRequests.push({ resolve });
      });
    }
    return Promise.resolve({ json: async () => ({}) });
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader overlapping batches', () => {
  it('keeps the composer locked until every overlapping save settles', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    expect(h.locked).toBe(true);
    const firstCompletion = finishTransloaditBatch(uppy, firstId, 'a.png', 0);
    expect(h.saveRequests).toHaveLength(1);

    // A second batch arrives while the first batch's save is pending.
    const secondId = addFile(uppy, 'b.png');
    expect(h.locked).toBe(true);
    const secondCompletion = finishTransloaditBatch(uppy, secondId, 'b.png', 1);
    expect(h.saveRequests).toHaveLength(2);

    // The second save resolves first; the first save still holds the lock.
    await act(async () => {
      h.saveRequests[1].resolve({ json: async () => savedMedia('b.png') });
      await secondCompletion;
    });
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.locked).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve({ json: async () => savedMedia('a.png') });
      await firstCompletion;
    });
    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.locked).toBe(false);
  });

  it('stays locked while a later batch is still queued behind a settled save', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const firstCompletion = finishTransloaditBatch(uppy, firstId, 'a.png', 0);
    expect(h.saveRequests).toHaveLength(1);

    const secondId = addFile(uppy, 'b.png');
    await act(async () => {
      h.saveRequests[0].resolve({ json: async () => savedMedia('a.png') });
      await firstCompletion;
    });

    // The first save is done, but the second batch is still queued.
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);

    const secondCompletion = finishTransloaditBatch(uppy, secondId, 'b.png', 1);
    await act(async () => {
      h.saveRequests[1].resolve({ json: async () => savedMedia('b.png') });
      await secondCompletion;
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(uppy.getState().files[secondId]).toBeUndefined();
    expect(h.locked).toBe(false);
  });

  it('does not release the lock from an error while another batch save is pending', async () => {
    const { uppy, onUploadSuccess } = renderUploader({
      preserveFilesOnError: true,
    });
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const firstCompletion = finishTransloaditBatch(uppy, firstId, 'a.png', 0);
    expect(h.saveRequests).toHaveLength(1);

    await act(async () => {
      await uppy.emit('error', new Error('upload failed'));
    });
    expect(h.locked).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve({ json: async () => savedMedia('a.png') });
      await firstCompletion;
    });
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.locked).toBe(false);
  });

  it('releases the lock when a completed batch file waits for thumbnails', async () => {
    h.transloadit = [];
    h.thumbnailPending = true;
    const { uppy } = renderUploader();
    await act(async () => {});

    const id = addFile(uppy, 'a.png');
    expect(h.locked).toBe(true);

    await act(async () => {
      await uppy.emit('complete', {
        successful: [{ id, meta: { addedOrder: '0' }, response: { body: {} } }],
        failed: [],
        transloadit: [],
      });
    });

    // The successful file is retained only for thumbnail generation, which is
    // not upload work, so the composer unlocks.
    expect(uppy.getState().files[id]).toBeDefined();
    expect(h.locked).toBe(false);
  });

  it('keeps a failed file retryable without holding the lock', async () => {
    h.transloadit = [];
    const { uppy } = renderUploader();
    await act(async () => {});

    const failedId = addFile(uppy, 'a.png');
    expect(h.locked).toBe(true);
    const error = new Error('upload failed');
    uppy.setFileState(failedId, { error });

    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [{ id: failedId, meta: { addedOrder: '0' }, error }],
        transloadit: [],
      });
    });

    // The error row survives so a consumer can show and retry it, and an
    // errored file is not active work, so the composer unlocks.
    expect(uppy.getState().files[failedId]).toMatchObject({ error });
    expect(h.locked).toBe(false);
  });

  it('removes a successful file but keeps a failed file from the same batch', async () => {
    h.transloadit = [];
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const successfulId = addFile(uppy, 'a.png');
    const failedId = addFile(uppy, 'b.png');
    const error = new Error('upload failed');
    uppy.setFileState(failedId, { error });

    await act(async () => {
      await uppy.emit('complete', {
        successful: [
          { id: successfulId, meta: { addedOrder: '0' }, response: { body: {} } },
        ],
        failed: [{ id: failedId, meta: { addedOrder: '1' }, error }],
        transloadit: [],
      });
    });

    expect(uppy.getState().files[successfulId]).toBeUndefined();
    expect(uppy.getState().files[failedId]).toMatchObject({ error });
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.locked).toBe(false);
  });

  it('stays locked when a second batch is queued behind a failed file', async () => {
    h.transloadit = [];
    const { uppy } = renderUploader();
    await act(async () => {});

    const failedId = addFile(uppy, 'a.png');
    const error = new Error('upload failed');
    uppy.setFileState(failedId, { error });
    const secondId = addFile(uppy, 'b.png');

    // The first batch completes with only a failure; the retained errored
    // file must not unlock the composer while the second batch is pending.
    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [{ id: failedId, meta: { addedOrder: '0' }, error }],
        transloadit: [],
      });
    });

    expect(uppy.getState().files[failedId]).toBeDefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);
  });

  it('re-locks the composer when a failed file is retried', async () => {
    h.transloadit = [];
    const { uppy } = renderUploader();
    await act(async () => {});

    const failedId = addFile(uppy, 'a.png');
    const error = new Error('upload failed');
    uppy.setFileState(failedId, { error });

    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [{ id: failedId, meta: { addedOrder: '0' }, error }],
        transloadit: [],
      });
    });
    expect(h.locked).toBe(false);

    // Retrying clears the error in Uppy and starts upload work again.
    uppy.setFileState(failedId, { error: null });
    await act(async () => {
      await uppy.emit('retry-all', [uppy.getState().files[failedId]]);
    });
    expect(h.locked).toBe(true);

    h.locked = false;
    uppy.setFileState(failedId, { error });
    await act(async () => {
      await uppy.emit('upload-retry', uppy.getState().files[failedId]);
    });
    expect(h.locked).toBe(true);

    // A single-file retry never emits `complete`, so the success must release
    // the lock itself instead of leaving the composer locked forever.
    uppy.setFileState(failedId, { error: null });
    await act(async () => {
      await uppy.emit(
        'upload-success',
        uppy.getState().files[failedId],
        { body: savedMedia('a.png') }
      );
    });
    expect(h.locked).toBe(false);
  });

  it('releases the lock after a retried Transloadit file finishes its assembly', async () => {
    const { uppy } = renderUploader();
    await act(async () => {});

    const failedId = addFile(uppy, 'a.png');
    const error = new Error('assembly failed');
    uppy.setFileState(failedId, { error });

    // The failing batch leaves the file retryable and releases the lock.
    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [{ id: failedId, meta: { addedOrder: '0' }, error }],
        transloadit: [{ results: {} }],
      });
    });
    expect(h.locked).toBe(false);

    // A per-file retry re-locks and starts a fresh Transloadit assembly.
    uppy.setFileState(failedId, {
      error: null,
      transloadit: { assembly: 'asm-retry' },
    });
    await act(async () => {
      await uppy.emit('upload-retry', uppy.getState().files[failedId]);
    });
    expect(h.locked).toBe(true);

    // Uploading the bytes is not settlement: the assembly still has to finish
    // encoding, so the composer stays locked past upload-success.
    await act(async () => {
      await uppy.emit('upload-success', uppy.getState().files[failedId], {
        body: savedMedia('a.png'),
      });
    });
    expect(h.locked).toBe(true);

    // The retried assembly finishing settles the retry and unlocks.
    await act(async () => {
      await uppy.emit('transloadit:complete', {
        assembly_id: 'asm-retry',
        results: {},
      });
    });
    expect(h.locked).toBe(false);
  });
});
