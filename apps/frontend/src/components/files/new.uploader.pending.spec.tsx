import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

// A tiny Uppy stand-in: the hook only needs the event bus, file map, and the
// small API surface it calls. Keeping the fake per-instance is the point of the
// test — two editors must own two independent pending-operation keys.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  saveRequests: [] as Array<{ resolve: (value: any) => void }>,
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
    iteratePlugins() {}
    clear() {
      this.files = {};
    }
    destroy() {}
    log() {}
    info() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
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
      // Real Uppy emits `file-removed` synchronously, which is what makes the
      // save-phase lock race reproducible.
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
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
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
  useToaster: () => ({ show: vi.fn() }),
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

import { useUppyUploader } from './new.uploader';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';

const props = (onUploadSuccess = vi.fn()) => ({
  onUploadSuccess,
  onStart: vi.fn(),
  onEnd: vi.fn(),
  allowedFileTypes: 'image/*',
});

const file = (name: string) => ({
  name,
  size: 10,
  type: 'image/png',
});

// Shape Uppy hands to the `complete` handler after a Transloadit batch.
const transloaditComplete = (id: string, name: string, order = 0) => ({
  successful: [{ id, meta: { addedOrder: String(order) }, response: { body: {} } }],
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

const savedMedia = (id: string, name: string) => ({
  id,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
});

beforeEach(() => {
  h.instances = [];
  h.transloadit = [];
  h.saveRequests = [];
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/save-media') {
      return new Promise((resolve) => {
        h.saveRequests.push({ resolve });
      });
    }
    return Promise.resolve({ json: async () => ({}) });
  });
  useLaunchStore.getState().reset();
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader pending-operation locking', () => {
  it('keeps the composer locked until every uploader finishes', async () => {
    const successA = vi.fn();
    const successB = vi.fn();
    const propsA = props(successA);
    const propsB = props(successB);

    const a = renderHook(() => useUppyUploader(propsA));
    const b = renderHook(() => useUppyUploader(propsB));
    const uppyA = h.instances[0];
    const uppyB = h.instances[1];

    act(() => {
      uppyA.addFile(file('a.png'));
      uppyB.addFile(file('b.png'));
    });

    expect(Object.keys(useLaunchStore.getState().pendingOperations)).toHaveLength(2);
    expect(useLaunchStore.getState().locked).toBe(true);

    // Upload A finishes: only A's key is released, B is still in flight.
    await act(async () => {
      await uppyA.emit('complete', {
        successful: [
          {
            id: 'file-1',
            meta: { addedOrder: '0' },
            response: { body: { id: 'media-a', path: 'a.png' } },
          },
        ],
        failed: [],
      });
    });

    expect(successA).toHaveBeenCalledTimes(1);
    expect(Object.keys(useLaunchStore.getState().pendingOperations)).toHaveLength(1);
    expect(useLaunchStore.getState().locked).toBe(true);

    // B fails: its own failure releases the last lock.
    await act(async () => {
      await uppyB.emit('error', new Error('upload failed'));
    });

    expect(successB).not.toHaveBeenCalled();
    expect(useLaunchStore.getState().pendingOperations).toEqual({});
    expect(useLaunchStore.getState().locked).toBe(false);
    expect(a.result.current).toBeTruthy();
    expect(b.result.current).toBeTruthy();
  });

  it('keeps the lock for an upload that is still running after its editor remounts', async () => {
    const a = renderHook(() => useUppyUploader(props()));
    const b = renderHook(() => useUppyUploader(props()));
    const uppyA = h.instances[0];
    const uppyB = h.instances[1];

    act(() => {
      uppyA.addFile(file('a.png'));
      uppyB.addFile(file('b.png'));
    });
    expect(Object.keys(useLaunchStore.getState().pendingOperations)).toHaveLength(2);

    // Unmounting does not cancel the underlying Uppy upload; both keys stay.
    a.unmount();
    b.unmount();
    expect(Object.keys(useLaunchStore.getState().pendingOperations)).toHaveLength(2);
    expect(useLaunchStore.getState().locked).toBe(true);

    // The orphaned uploads release their own keys as they settle.
    await act(async () => {
      await uppyA.emit('error', new Error('upload failed'));
    });
    expect(Object.keys(useLaunchStore.getState().pendingOperations)).toHaveLength(1);
    expect(useLaunchStore.getState().locked).toBe(true);

    await act(async () => {
      await uppyB.emit('error', new Error('upload failed'));
    });
    expect(useLaunchStore.getState().pendingOperations).toEqual({});
    expect(useLaunchStore.getState().locked).toBe(false);
  });

  it('keeps the composer locked while a transloadit batch is still saving media', async () => {
    h.transloadit = ['transloadit-key'];
    const onUploadSuccess = vi.fn();
    renderHook(() => useUppyUploader(props(onUploadSuccess)));
    const uppy = h.instances[0];

    let fileId = '';
    act(() => {
      fileId = uppy.addFile(file('a.png'));
    });

    let completion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      completion = uppy.emit('complete', transloaditComplete(fileId, 'a.png'));
      await Promise.resolve();
    });

    // Uppy removed the uploaded file (firing `file-removed`) before the
    // save-media request resolved; the composer must stay locked regardless.
    expect(h.saveRequests).toHaveLength(1);
    expect(uppy.getState().files[fileId]).toBeUndefined();
    expect(useLaunchStore.getState().locked).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve({ json: async () => savedMedia('media-a', 'a.png') });
      await completion;
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a' }),
    ]);
    expect(useLaunchStore.getState().pendingOperations).toEqual({});
    expect(useLaunchStore.getState().locked).toBe(false);
  });

  it('keeps the lock until every overlapping transloadit save resolves', async () => {
    h.transloadit = ['transloadit-key'];
    const onUploadSuccess = vi.fn();
    renderHook(() => useUppyUploader(props(onUploadSuccess)));
    const uppy = h.instances[0];

    let firstId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
    });

    let firstCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      firstCompletion = uppy.emit(
        'complete',
        transloaditComplete(firstId, 'a.png', 0)
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);
    expect(useLaunchStore.getState().locked).toBe(true);

    // Drop a second batch while the first batch's save-media is still running.
    let secondId = '';
    act(() => {
      secondId = uppy.addFile(file('b.png'));
    });

    let secondCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      secondCompletion = uppy.emit(
        'complete',
        transloaditComplete(secondId, 'b.png', 1)
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(2);
    expect(useLaunchStore.getState().locked).toBe(true);

    // The second batch's save resolves first; the first save still holds it.
    await act(async () => {
      h.saveRequests[1].resolve({
        json: async () => savedMedia('media-b', 'b.png'),
      });
      await secondCompletion;
    });
    expect(useLaunchStore.getState().locked).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve({
        json: async () => savedMedia('media-a', 'a.png'),
      });
      await firstCompletion;
    });
    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(useLaunchStore.getState().pendingOperations).toEqual({});
    expect(useLaunchStore.getState().locked).toBe(false);
  });

  it('leaves pending operations empty when an idle uploader unmounts', () => {
    const a = renderHook(() => useUppyUploader(props()));
    expect(useLaunchStore.getState().pendingOperations).toEqual({});

    a.unmount();
    expect(useLaunchStore.getState().pendingOperations).toEqual({});
    expect(useLaunchStore.getState().locked).toBe(false);
  });
});
