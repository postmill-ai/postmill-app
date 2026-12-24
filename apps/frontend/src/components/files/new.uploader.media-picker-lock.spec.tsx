import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  lockOwners: new Set<string>(),
  setLocked: vi.fn(),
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

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    log() {}
    info() {}
    setState(state: any) {
      if (state?.files) this.files = state.files;
    }

    clear() {
      this.files = {};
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
      const handlers = this.handlers.get(event) || [];
      const onceHandlers = this.onceHandlers.get(event) || [];
      this.onceHandlers.delete(event);
      return Promise.all([
        ...handlers.map((handler) => handler(...args)),
        ...onceHandlers.map((handler) => handler(...args)),
      ]);
    }

    iteratePlugins(callback: (plugin: any) => void) {
      callback({ id: 'ThumbnailGenerator', queueProcessing: false });
    }

    getFiles() {
      return Object.values(this.files);
    }

    getFile(id: string) {
      return this.files[id];
    }

    getState() {
      return { files: this.files, info: [] as never[] };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id, progress: { percentage: 0 } };
      this.files[id] = stored;
      this.emit('file-added', stored);
      return id;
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
    transloadit: ['transloadit-key', 'template-id'],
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
  useFetch: () => vi.fn(() => Promise.resolve({ json: async () => ({}) })),
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: (owner: string) => {
        h.lockOwners.add(owner);
        h.setLocked(true);
      },
      releaseLock: (owner: string) => {
        h.lockOwners.delete(owner);
        if (h.lockOwners.size === 0) h.setLocked(false);
      },
    }),
}));
vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: (): undefined => undefined,
}));
vi.mock(
  '@postmill-ai/frontend/components/media-tools/designer/read-error-message',
  () => ({ readErrorMessage: async (_res: unknown, fallback: string) => fallback })
);

import { useUppyUploader } from './new.uploader';

const renderUploader = () => {
  const onFileUploadError = vi.fn();
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess: vi.fn(),
      onFileUploadSuccess: vi.fn(),
      onFileUploadError,
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes: 'image/*',
      preserveFilesOnError: true,
    })
  );
  return { uppy: h.instances[0], onFileUploadError };
};

const addFile = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile({ name, size: 10, type: 'image/png' });
  });
  return id;
};

const flushTimers = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

beforeEach(() => {
  h.instances = [];
  h.lockOwners = new Set();
  h.setLocked = vi.fn();
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader media picker lock', () => {
  it('releases the lock when a preserved Transloadit batch fails without a complete event', async () => {
    const { uppy, onFileUploadError } = renderUploader();
    const id = addFile(uppy, 'rejected.png');
    expect(h.setLocked).toHaveBeenLastCalledWith(true);
    uppy.setFileState(id, {
      progress: { uploadComplete: true, postprocess: { mode: 'indeterminate' } },
    });

    // An assembly error emits `upload-error` + `error`; a preserved file never
    // reaches the batch `complete` handler.
    await act(async () => {
      await uppy.emit('upload-error', uppy.getFile(id), new Error('Assembly failed'));
      await uppy.emit('error', new Error('Assembly failed'));
    });
    await flushTimers();

    await waitFor(() => expect(onFileUploadError).toHaveBeenCalled());
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(uppy.getState().files[id]).toBeDefined();
  });

  it('releases the lock when a preserved Transloadit retry succeeds without a complete event', async () => {
    const { uppy } = renderUploader();
    const id = addFile(uppy, 'retried.png');
    // State left behind by a preserved failure whose batch never completed.
    uppy.setFileState(id, {
      error: 'Assembly failed',
      progress: { uploadComplete: true, postprocess: { mode: 'indeterminate' } },
    });

    await act(async () => {
      await uppy.emit('upload-retry', uppy.getFile(id));
    });
    uppy.setFileState(id, { error: null, progress: { uploadComplete: true } });

    await act(async () => {
      await uppy.emit('postprocess-complete', uppy.getFile(id));
    });

    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('keeps the lock while another transfer is still in flight', async () => {
    const { uppy } = renderUploader();
    const failedId = addFile(uppy, 'failed.png');
    const activeId = addFile(uppy, 'active.png');
    uppy.setFileState(failedId, {
      progress: { uploadComplete: true, postprocess: { mode: 'indeterminate' } },
    });
    uppy.setFileState(activeId, {
      progress: { uploadStarted: 1, uploadComplete: false },
    });

    await act(async () => {
      await uppy.emit('upload-error', uppy.getFile(failedId), new Error('Assembly failed'));
      await uppy.emit('error', new Error('Assembly failed'));
    });
    await flushTimers();

    expect(h.setLocked).not.toHaveBeenCalledWith(false);
  });
});
