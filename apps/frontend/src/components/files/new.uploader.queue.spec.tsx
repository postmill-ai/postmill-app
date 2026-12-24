import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The hook only needs Uppy's event bus, file map and the small API it calls.
// Keep one fake per instance: overlapping batches happen inside a single
// uploader, and a second batch must stay queued while the first one saves.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  saveRequests: [] as Array<{ resolve: (value: any) => void }>,
  locked: false,
  toasts: [] as any[][],
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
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

    emit(event: string, ...args: any[]) {
      return Promise.all(
        (this.handlers.get(event) || []).map((handler) => handler(...args))
      );
    }

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
    setState() {}
    iteratePlugins() {}
    log() {}
    info() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] as never[], currentUploads: {} };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id };
      this.files[id] = stored;
      this.emit('file-added', stored);
      return id;
    }

    removeFile(id: string) {
      const file = this.files[id];
      if (!file) return;
      delete this.files[id];
      this.emit('file-removed', file);
    }

    clear() {
      this.files = {};
    }

    cancelAll() {}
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
  getUppyUploadPlugin: () => ({
    plugin: class {},
    options: {},
  }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: h.transloadit,
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({
    show: (...args: any[]) => {
      h.toasts.push(args);
    },
  }),
}));
vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT: () => (_key: string, fallback?: string) => fallback || _key,
  })
);
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: (_owner: string) => {
        h.locked = true;
      },
      releaseLock: (_owner: string) => {
        h.locked = false;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const file = (name: string) => ({
  name,
  size: 10,
  type: 'image/png',
});

const transloaditComplete = (id: string, name: string, order = 0) => ({
  successful: [
    { id, meta: { addedOrder: String(order) }, response: { body: {} } },
  ],
  failed: [] as never[],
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

const localComplete = (id: string, name: string, order = 0) => ({
  successful: [
    {
      id,
      meta: { addedOrder: String(order) },
      response: { body: { id: `media-${name}`, name } },
    },
  ],
  failed: [] as never[],
});

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null as null,
  type: 'image',
});

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return { uppy: h.instances[0], onUploadSuccess, onEnd };
};

const startBatch = async (
  uppy: any,
  name: string,
  order = 0
): Promise<{ id: string; completion: Promise<unknown> }> => {
  let id = '';
  act(() => {
    id = uppy.addFile(file(name));
  });
  let completion: Promise<unknown> = Promise.resolve();
  await act(async () => {
    completion = uppy.emit('complete', transloaditComplete(id, name, order));
    await Promise.resolve();
  });
  return { id, completion };
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.saveRequests = [];
  h.locked = false;
  h.toasts = [];
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve({
        json: async () => ({
          maxBytes: 1024 * 1024 * 1024,
          image: { maxBytes: 50 * 1024 * 1024 },
          video: { maxBytes: 1024 * 1024 * 1024 },
          audio: { maxBytes: 50 * 1024 * 1024 },
          document: { maxBytes: 50 * 1024 * 1024 },
        }),
      });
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
  it('keeps a second batch queued and the composer locked while the first batch saves', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const first = await startBatch(uppy, 'a.png', 0);
    expect(h.locked).toBe(true);
    expect(h.saveRequests).toHaveLength(1);
    expect(uppy.getState().files[first.id]).toBeUndefined();

    // Drop a second batch while the first batch's save-media is pending.
    let secondId = '';
    act(() => {
      secondId = uppy.addFile(file('b.png'));
    });
    expect(h.locked).toBe(true);

    // The first batch settles: it must not clear or unlock the second one.
    await act(async () => {
      h.saveRequests[0].resolve({ ok: true, json: async () => savedMedia('a.png') });
      await first.completion;
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);
  });

  it('releases the lock only after every overlapping save resolves, whichever finishes first', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const first = await startBatch(uppy, 'a.png', 0);
    const second = await startBatch(uppy, 'b.png', 1);

    expect(h.saveRequests).toHaveLength(2);
    expect(h.locked).toBe(true);

    // The second batch's save resolves first; the first save still holds it.
    await act(async () => {
      h.saveRequests[1].resolve({ ok: true, json: async () => savedMedia('b.png') });
      await second.completion;
    });
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.locked).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve({ ok: true, json: async () => savedMedia('a.png') });
      await first.completion;
    });
    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.locked).toBe(false);
  });

  it('completes a Transloadit batch with no assembly result without throwing or stranding the lock', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    let fileId = '';
    act(() => {
      fileId = uppy.addFile(file('a.png'));
    });
    expect(h.locked).toBe(true);

    // Every file failed before an assembly was created, so the plugin attaches
    // `transloadit: []`. There is nothing to save, but the handler must not
    // throw before it releases the composer lock.
    await act(async () => {
      await uppy.emit('complete', {
        successful: [
          { id: fileId, meta: { addedOrder: '0' }, response: { body: {} } },
        ],
        failed: [],
        transloadit: [],
      });
    });

    expect(uppy.getState().files[fileId]).toBeUndefined();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.locked).toBe(false);
    // The batch produced nothing, so the user gets a durable warning instead
    // of only Uppy's transient info message.
    expect(h.toasts).toContainEqual(['Upload failed', 'warning']);
  });

  it('treats an assembly status without results as a failed save and keeps the queued batch', async () => {
    // The release base keeps a `complete` batch's failed files in the queue so
    // a consumer can still show or retry them; the per-file error path above
    // removes them once the server message has been reported.
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    let failedId = '';
    let queuedId = '';
    act(() => {
      failedId = uppy.addFile(file('a.png'));
      queuedId = uppy.addFile(file('b.png'));
    });

    // The assembly errored or was cancelled: Uppy still records the status but
    // there are no encoded outputs. The queued batch is not touched.
    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [{ id: failedId, meta: { addedOrder: '0' } }],
        transloadit: [{}],
      });
    });

    expect(uppy.getState().files[failedId]).toBeDefined();
    expect(uppy.getState().files[queuedId]).toBeDefined();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.locked).toBe(true);
    expect(h.toasts).toContainEqual(['Upload failed', 'warning']);
  });

  it('removes only the completed local batch and keeps the lock for the queued batch', async () => {
    h.transloadit = [];
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });
    expect(h.locked).toBe(true);

    await act(async () => {
      await uppy.emit('complete', localComplete(firstId, 'a.png', 0));
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.locked).toBe(true);

    await act(async () => {
      await uppy.emit('complete', localComplete(secondId, 'b.png', 1));
    });

    expect(uppy.getState().files[secondId]).toBeUndefined();
    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(h.locked).toBe(false);
  });
});
