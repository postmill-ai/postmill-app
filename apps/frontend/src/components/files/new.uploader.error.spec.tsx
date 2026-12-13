import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  locked: false,
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    currentUploads: Record<string, any> = {};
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
    log() {}
    info() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, currentUploads: this.currentUploads };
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
  useFetch: () => vi.fn(async () => ({ json: async () => ({}) })),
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

const file = (name: string) => ({
  name,
  size: 10,
  type: 'image/png',
});

const localComplete = (id: string, name: string, order = 0) => ({
  successful: [
    {
      id,
      meta: { addedOrder: String(order) },
      response: { body: { id: `media-${name}`, name } },
    },
  ],
  failed: [],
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

beforeEach(() => {
  h.instances = [];
  h.transloadit = [];
  h.locked = false;
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader error handling', () => {
  it('keeps another queued file and the lock when Uppy re-emits a per-file error without a file', async () => {
    const { uppy, onUploadSuccess } = renderUploader();

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });
    expect(h.locked).toBe(true);

    await act(async () => {
      // Installed @uppy/core sets the file's error, re-emits `error` with no
      // file, and only then emits `upload-error` with the failing file.
      uppy.getState().files[firstId].error = 'upload failed';
      uppy.emit('error', new Error('Failed to upload a.png'));
      uppy.emit(
        'upload-error',
        uppy.getState().files[firstId],
        new Error('upload failed')
      );
      await Promise.resolve();
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);

    await act(async () => {
      await uppy.emit('complete', localComplete(secondId, 'b.png', 1));
    });

    expect(uppy.getState().files[secondId]).toBeUndefined();
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.locked).toBe(false);
  });

  it('clears the queue only for a whole-upload error that names no file', () => {
    const { uppy } = renderUploader();

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });

    act(() => {
      uppy.emit('error', new Error('upload run failed'));
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeUndefined();
    expect(h.locked).toBe(false);
  });

  it('defers removing a failed file while its Transloadit assembly is active', async () => {
    h.transloadit = ['transloadit-key'];
    const { uppy } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
      uppy.currentUploads = { upload1: { fileIDs: [firstId] } };
    });

    await act(async () => {
      uppy.getState().files[firstId].error = 'assembly failed';
      uppy.emit('error', new Error('Failed to upload a.png'));
      uppy.emit(
        'upload-error',
        uppy.getState().files[firstId],
        new Error('assembly failed')
      );
      await Promise.resolve();
    });

    // Removing a file from an active assembly throws, so it stays until the
    // run finishes.
    expect(uppy.getState().files[firstId]).toBeDefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);

    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [uppy.getState().files[firstId]],
        transloadit: [{ results: {} }],
      });
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);
  });

  it('removes a deferred failed file once its upload run ends without completing', async () => {
    h.transloadit = ['transloadit-key'];
    const { uppy } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
      uppy.currentUploads = { upload1: { fileIDs: [firstId] } };
    });

    await act(async () => {
      uppy.getState().files[firstId].error = 'assembly failed';
      uppy.emit('error', new Error('Failed to upload a.png'));
      uppy.emit(
        'upload-error',
        uppy.getState().files[firstId],
        new Error('assembly failed')
      );
      await Promise.resolve();
    });
    expect(uppy.getState().files[firstId]).toBeDefined();

    // Uppy removes the failed run and emits a run-level error instead of
    // `complete`; the deferred removal must still happen.
    await act(async () => {
      uppy.currentUploads = {};
      uppy.emit('error', new Error('upload run failed'));
      await Promise.resolve();
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);
  });
});
