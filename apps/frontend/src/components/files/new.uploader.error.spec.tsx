import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  locked: false,
  toasts: [] as any[][],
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
    setState() {}
    iteratePlugins() {}
    log() {}
    info() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] as never[], currentUploads: this.currentUploads };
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
  useFetch: () =>
    vi.fn(async () => ({
      json: async () => ({
        maxBytes: 1024 * 1024 * 1024,
        image: { maxBytes: 50 * 1024 * 1024 },
        video: { maxBytes: 1024 * 1024 * 1024 },
        audio: { maxBytes: 50 * 1024 * 1024 },
        document: { maxBytes: 50 * 1024 * 1024 },
      }),
    })),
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
  h.toasts = [];
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader error handling', () => {
  it('reports the server message before removing a default failed file', async () => {
    const onFileUploadError = vi.fn();
    renderHook(() =>
      useUppyUploader({
        onUploadSuccess: vi.fn(),
        onFileUploadError,
        onStart: vi.fn(),
        onEnd: vi.fn(),
        allowedFileTypes: 'image/*',
      })
    );
    const uppy = h.instances[0];

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });
    expect(h.locked).toBe(true);

    await act(async () => {
      // Uppy sets the file's error and emits the fileless `error` before the
      // per-file `upload-error`; both happen in one synchronous burst.
      uppy.getState().files[firstId].error = 'upload failed';
      const errorEmit = uppy.emit('error', new Error('Failed to upload a.png'));
      const uploadErrorEmit = uppy.emit(
        'upload-error',
        uppy.getState().files[firstId],
        new Error('upload failed'),
        {
          status: 400,
          responseText: JSON.stringify({ message: 'Storage is full' }),
        }
      );
      await Promise.all([errorEmit, uploadErrorEmit]);
    });

    // The failed file must survive the synchronous burst long enough for the
    // async listener to report the server's message; otherwise it is removed
    // and the callback is skipped.
    expect(onFileUploadError).toHaveBeenCalledWith(
      expect.objectContaining({ id: firstId }),
      'Storage is full'
    );
    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);
  });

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

    // The surviving file is handed to the composer, so its media is confirmed
    // on the post rather than left as a passive Files row.
    expect(uppy.getState().files[secondId]).toBeUndefined();
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.locked).toBe(false);
  });

  it('keeps a later queued batch when an earlier batch completes', async () => {
    const { uppy, onUploadSuccess } = renderUploader();

    let firstId = '';
    let laterId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      laterId = uppy.addFile(file('later.png'));
    });

    await act(async () => {
      await uppy.emit('complete', localComplete(firstId, 'a.png', 0));
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[laterId]).toBeDefined();
    expect(h.locked).toBe(true);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
  });

  it('keeps a persistent Files notice when the saved rows cannot reach the composer', async () => {
    const onUploadSuccess = vi.fn(() => {
      throw new TypeError('appendImages is not a function');
    });
    renderHook(() =>
      useUppyUploader({
        onUploadSuccess,
        onStart: vi.fn(),
        onEnd: vi.fn(),
        allowedFileTypes: 'image/*',
      })
    );
    const uppy = h.instances[0];

    let fileId = '';
    act(() => {
      fileId = uppy.addFile(file('a.png'));
    });

    await act(async () => {
      await uppy.emit('complete', localComplete(fileId, 'a.png', 0));
    });

    // The rows persisted, so the user still gets a direct, dismissible notice
    // that names Files rather than discovering the media by hand.
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0][1]).toBe('warning');
    expect(h.toasts[0][2]).toBe('/files');
    expect(h.toasts[0][4]).toBe(true);
    // A throwing consumer must not strand the composer lock.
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
