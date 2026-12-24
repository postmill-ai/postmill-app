import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The uploader removes only the completed batch's own files. A second batch may
// already be queued or uploading; dropping it from Uppy's state would prevent
// its `complete` event from ever delivering its media.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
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
    once() {}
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
      this.emit('file-removed', file);
    }

    clear() {
      this.files = {};
    }

    cancelAll() {
      this.clear();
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
  getUppyUploadPlugin: () => ({
    plugin: class {},
    options: {},
  }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: [] as never[],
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
      acquireLock: () => {
        h.locked = true;
      },
      releaseLock: () => {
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

const localComplete = (files: { id: string; name: string }[]) => ({
  successful: files.map((f, order) => ({
    id: f.id,
    meta: { addedOrder: String(order) },
    response: { body: { id: `media-${f.name}`, name: f.name } },
  })),
  failed: [] as never[],
});

const renderUploader = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
      ...props,
    })
  );
  return { uppy: h.instances[0], onUploadSuccess, onEnd };
};

beforeEach(() => {
  h.instances = [];
  h.locked = false;
  h.fetch = vi.fn(() =>
    Promise.resolve({
      json: async () => ({
        maxBytes: 1024 * 1024 * 1024,
        image: { maxBytes: 50 * 1024 * 1024 },
        video: { maxBytes: 1024 * 1024 * 1024 },
        audio: { maxBytes: 50 * 1024 * 1024 },
        document: { maxBytes: 50 * 1024 * 1024 },
      }),
    })
  );
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader batch cleanup', () => {
  it('removes only the completed batch and keeps an in-flight batch', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });

    await act(async () => {
      await uppy.emit('complete', localComplete([{ id: firstId, name: 'a.png' }]));
    });

    // The first batch's file is gone; the second batch survives so its own
    // completion (and its Files notice) can still be delivered.
    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
  });

  it('delivers both batches when the second completes after the first', async () => {
    const { uppy, onUploadSuccess, onEnd } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });

    await act(async () => {
      await uppy.emit('complete', localComplete([{ id: firstId, name: 'a.png' }]));
    });
    // The second batch is still queued, so the composer stays locked and onEnd
    // waits until no queued or uploading file remains.
    expect(onEnd).not.toHaveBeenCalled();
    await act(async () => {
      await uppy.emit('complete', localComplete([{ id: secondId, name: 'b.png' }]));
    });

    expect(uppy.getState().files).toEqual({});
    expect(onUploadSuccess).toHaveBeenNthCalledWith(1, [
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(onUploadSuccess).toHaveBeenNthCalledWith(2, [
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('keeps this batch’s failed files when the host opts into retry', async () => {
    const { uppy } = renderUploader({ preserveFilesOnError: true });
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });

    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [{ id: firstId, meta: { addedOrder: '0' }, error: 'nope' }],
      });
    });

    expect(uppy.getState().files[firstId]).toBeDefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
  });
});
