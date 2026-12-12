import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  toast: vi.fn(),
  locked: false,
  pendingOperations: new Set<string>(),
  limits: {} as any,
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    preprocessors: ((fileIDs: string[]) => Promise<void>)[] = [];
    uploaders: ((fileIDs: string[]) => Promise<void> | void)[] = [];
    uploaded: string[] = [];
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

    addPreProcessor(callback: (fileIDs: string[]) => Promise<void>) {
      this.preprocessors.push(callback);
    }

    addUploader(callback: (fileIDs: string[]) => Promise<void> | void) {
      this.uploaders.push(callback);
    }

    use(Plugin: any) {
      const plugin = new Plugin(this);
      plugin.install?.();
    }

    setOptions() {}
    log() {}
    info() {}
    once() {}
    iteratePlugins() {}

    setFileMeta(id: string, meta: Record<string, unknown>) {
      if (!this.files[id]) return;
      this.files[id].meta = { ...(this.files[id].meta || {}), ...meta };
    }

    setFileState(id: string, state: Record<string, unknown>) {
      if (!this.files[id]) return;
      this.files[id] = { ...this.files[id], ...state };
    }

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return {
        files: this.files,
        currentUploads: {},
        capabilities: { individualCancellation: true },
      };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id, meta: {} };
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

    cancelAll = vi.fn();

    // Mirrors the parts of Uppy's upload run this hook depends on: run the
    // pre-processors for the queued files, then the uploader, then `complete`.
    // A pre-processor rejection is the whole-run error Uppy emits in `upload()`.
    async runUpload() {
      let ids = Object.keys(this.files);
      try {
        for (const preprocessor of this.preprocessors) {
          await preprocessor(ids);
          ids = ids.filter((id) => this.files[id]);
        }
      } catch (error) {
        await this.emit('error', error);
        return;
      }

      this.uploaded = [...ids];
      for (const uploader of this.uploaders) {
        await uploader(ids);
      }

      const successful = ids.map((id) => {
        const file = this.files[id];
        return {
          id,
          name: file.name,
          meta: file.meta,
          response: { body: { id: `media-${file.name}`, name: file.name } },
        };
      });
      await this.emit('complete', { successful, failed: [] });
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
    plugin: class FakeUploader {
      uppy: any;
      constructor(uppy: any) {
        this.uppy = uppy;
      }
      install() {
        this.uppy.addUploader((fileIDs: string[]) => {
          this.uppy.uploaded = [...fileIDs];
        });
      }
    },
    options: {},
  }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: [],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));
vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT: () => (key: string, fallback: string, vars?: Record<string, unknown>) =>
      Object.entries(vars ?? {}).reduce(
        (text, [name, value]) => text.split(`{{${name}}}`).join(String(value)),
        fallback || key
      ),
  })
);
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(async () => ({ json: async () => h.limits })),
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      beginPendingOperation: (operationId: string) => {
        h.pendingOperations.add(operationId);
        h.locked = true;
      },
      endPendingOperation: (operationId: string) => {
        h.pendingOperations.delete(operationId);
        h.locked = h.pendingOperations.size > 0;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const MB = 1024 * 1024;

const file = (name: string, type: string, size = 10) => ({
  name,
  size,
  type,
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
  return { uppy: h.instances.at(-1), onUploadSuccess, onEnd };
};

const flushLimits = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

beforeEach(() => {
  h.instances = [];
  h.toast.mockReset();
  h.pendingOperations.clear();
  h.locked = false;
  h.limits = {
    maxBytes: 1024 * MB,
    image: { maxBytes: 10 * MB },
    video: { maxBytes: 1024 * MB },
    audio: { maxBytes: 50 * MB },
    document: { maxBytes: 50 * MB },
  };
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader / rejected files', () => {
  it('keeps and uploads the valid file when another queued file has a disallowed type', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await flushLimits();

    act(() => {
      uppy.addFile(file('a.png', 'image/png'));
      uppy.addFile(file('b.svg', 'image/svg+xml'));
    });

    await act(async () => {
      await uppy.runUpload();
    });

    expect(h.toast).toHaveBeenCalledWith(
      expect.stringContaining('not allowed'),
      'warning'
    );
    expect(uppy.uploaded).toHaveLength(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
  });

  it('keeps and uploads the valid file when another queued file exceeds its size limit', async () => {
    h.limits.image.maxBytes = MB;
    const { uppy, onUploadSuccess } = renderUploader();
    await flushLimits();

    act(() => {
      uppy.addFile(file('a.png', 'image/png', 512));
      uppy.addFile(file('b.png', 'image/png', 2 * MB));
    });

    await act(async () => {
      await uppy.runUpload();
    });

    expect(h.toast).toHaveBeenCalledWith(
      expect.stringContaining('the image limit is'),
      'warning'
    );
    expect(uppy.uploaded).toHaveLength(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
  });

  it('does not report an all-rejected selection as a successful batch', async () => {
    const { uppy, onUploadSuccess, onEnd } = renderUploader();
    await flushLimits();

    act(() => {
      uppy.addFile(file('b.svg', 'image/svg+xml'));
    });

    await act(async () => {
      await uppy.runUpload();
    });

    expect(uppy.getState().files).toEqual({});
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalled();
  });
});
