import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// An upload-level error must only take down the file that failed. The composer
// can hold a second batch that is queued or uploading; clearing the whole Uppy
// instance removes that batch's state, which makes its `upload-success` and
// `complete` handlers throw on files that no longer exist and leaves its media
// saved in Files with no delivery to the composer.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  clearCalls: 0,
  locked: false,
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    currentUploads: Record<string, any> = {};
    infoState: any[] = [];
    capabilities = { individualCancellation: true };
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
    setFileState(id: string, patch: Record<string, any>) {
      this.files[id] = { ...this.files[id], ...patch };
    }
    setState(patch: Record<string, any>) {
      if ('info' in patch) this.infoState = patch.info;
      if ('error' in patch) this.error = patch.error;
    }
    iteratePlugins() {}
    once() {}
    log() {}
    info(message: string, type: string) {
      this.infoState.push({ message, type });
    }

    cancelAll = vi.fn();

    getFiles() {
      return Object.values(this.files);
    }

    getFile(id: string) {
      return this.files[id];
    }

    getState() {
      return {
        files: this.files,
        currentUploads: this.currentUploads,
        info: this.infoState,
      };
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
      // Uppy v4 disallows cancelling one file of an active Transloadit
      // assembly; the uploader must handle the throw without losing the queue.
      if (!this.capabilities.individualCancellation && this.currentUploads.active) {
        throw new Error(
          'The installed uploader plugin does not allow removing files during an upload.'
        );
      }
      delete this.files[id];
      this.emit('file-removed', file);
    }

    clear() {
      h.clearCalls += 1;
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
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: [],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () =>
    vi.fn(async () => ({
      json: async () => ({
        maxBytes: 1024 ** 3,
        image: { maxBytes: 50 * 1024 ** 2 },
        video: { maxBytes: 1024 ** 3 },
        audio: { maxBytes: 50 * 1024 ** 2 },
        document: { maxBytes: 50 * 1024 ** 2 },
      }),
    })),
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

const file = (name: string, started = true) => ({
  name,
  size: 10,
  type: 'image/png',
  progress: {
    percentage: 0,
    uploadStarted: started ? 1 : null,
    uploadComplete: null,
    bytesUploaded: 0,
    bytesTotal: 10,
  },
});

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  const onStart = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return { uppy: h.instances[0], onUploadSuccess, onEnd, onStart };
};

// Mirrors @uppy/core v4: a per-file `upload-error` first records the error on
// the file and then re-emits it as a fileless `error` event, before our own
// `upload-error` listener runs.
const failUpload = async (uppy: any, id: string, message = 'upload failed') => {
  uppy.getState().files[id].error = message;
  await uppy.emit('error', new Error(message));
  await uppy.emit('upload-error', uppy.getState().files[id], new Error(message));
};

const completeBatch = (files: { id: string; name: string }[], order = 0) => ({
  successful: files.map((f) => ({
    id: f.id,
    meta: { addedOrder: String(order) },
    response: { body: { id: `media-${f.name}`, name: f.name } },
  })),
  failed: [],
});

beforeEach(() => {
  h.instances = [];
  h.clearCalls = 0;
  h.locked = false;
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader upload-level errors with a batch in flight', () => {
  it('removes only the failed file and still delivers the in-flight batch', async () => {
    const { uppy, onUploadSuccess, onEnd } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });
    expect(h.locked).toBe(true);

    await act(async () => {
      await failUpload(uppy, firstId);
    });

    // Only the failed file is gone; the concurrent batch is untouched and the
    // composer stays locked while it is still uploading.
    expect(h.clearCalls).toBe(0);
    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);

    // The survivor's response must still be recorded. This used to throw on
    // `getState().files[id].progress` after the error handler cleared it.
    await act(async () => {
      await uppy.emit('upload-success', uppy.getState().files[secondId], {
        body: { Location: 'http://files.test/b.png' },
      });
    });
    expect(uppy.getState().files[secondId].uploadURL).toBe(
      'http://files.test/b.png'
    );

    await act(async () => {
      await uppy.emit('complete', completeBatch([{ id: secondId, name: 'b.png' }]));
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(onEnd).toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });

  it('keeps queued files on a fileless run-level error', async () => {
    const { uppy } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.png'));
      secondId = uppy.addFile(file('b.png'));
    });

    await act(async () => {
      await uppy.emit('error', new Error('upload run failed'));
    });

    expect(h.clearCalls).toBe(0);
    expect(uppy.getState().files[firstId]).toBeDefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);
  });

  it('keeps a queued batch when a preprocessor rejects another file', async () => {
    const { uppy } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.exe'));
      secondId = uppy.addFile(file('b.png'));
    });

    await act(async () => {
      // The type/size preprocessors remove the rejected file themselves and
      // then reject, which surfaces as an `error` event.
      uppy.removeFile(firstId);
      await uppy.emit('error', new Error('file type not allowed'));
    });

    expect(h.clearCalls).toBe(0);
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);
  });

  it('does not strand files from the run a preprocessor rejection aborted', async () => {
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    let rejectedId = '';
    let siblingId = '';
    act(() => {
      // Both files were added in one batch and the first failed the type check
      // before Uppy started uploading either of them.
      rejectedId = uppy.addFile(file('a.exe', false));
      siblingId = uppy.addFile(file('b.png', false));
    });

    await act(async () => {
      uppy.removeFile(rejectedId);
      await uppy.emit('error', new Error('file type not allowed'));
    });

    // The aborted run never starts its remaining files; leaving them queued
    // would keep the composer locked forever, so they are removed as before.
    expect(uppy.getState().files[siblingId]).toBeUndefined();
    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('releases the lock when the failed file was the last one', async () => {
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    let onlyId = '';
    act(() => {
      onlyId = uppy.addFile(file('a.png'));
    });
    expect(h.locked).toBe(true);

    await act(async () => {
      await failUpload(uppy, onlyId);
    });

    expect(h.clearCalls).toBe(0);
    expect(uppy.getState().files[onlyId]).toBeUndefined();
    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('defers a failed file that cannot be cancelled during a Transloadit assembly', async () => {
    const { uppy, onEnd } = renderUploader();
    await act(async () => {});

    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = uppy.addFile(file('a.mp4'));
      secondId = uppy.addFile(file('b.mp4'));
    });

    // Transloadit disables individual cancellation while an assembly runs.
    uppy.capabilities.individualCancellation = false;
    act(() => {
      uppy.currentUploads.active = { fileIDs: [firstId, secondId] };
    });

    await act(async () => {
      await failUpload(uppy, firstId);
    });

    // No throw escaped the error handler, and neither file was dropped from
    // the still-running assembly.
    expect(uppy.getState().files[firstId]).toBeDefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(h.locked).toBe(true);

    // Core removes the upload before emitting `complete`, so the deferred
    // failed file can be flushed there.
    uppy.currentUploads = {};
    await act(async () => {
      await uppy.emit('complete', {
        successful: [],
        failed: [{ id: firstId, meta: { addedOrder: '0' } }],
      });
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(onEnd).toHaveBeenCalled();
  });
});
