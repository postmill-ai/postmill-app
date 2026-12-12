import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: vi.fn(),
  pendingOperations: new Set<string>(),
  locked: false,
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class BasePlugin {}

  class Uppy {
    files: Record<string, any> = {};
    handlers: Record<string, ((...args: any[]) => any)[]> = {};

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}

    use() {}

    on(event: string, callback: (...args: any[]) => any) {
      (this.handlers[event] ||= []).push(callback);
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    iteratePlugins() {}

    setFileMeta() {}

    setFileState() {}

    setOptions() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    clear() {}

    cancelAll() {}

    emit(event: string, ...args: any[]) {
      return Promise.all(
        (this.handlers[event] || []).map((callback) => callback(...args))
      );
    }
  }

  return { default: Uppy, Uppy, BasePlugin };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {},
}));

vi.mock('@uppy/react', () => ({
  Dashboard: () => null,
}));

vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class Plugin {}, options: {} }),
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: h.transloadit,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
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

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (
    _key: string,
    fallback: string,
    params?: Record<string, unknown>
  ) =>
    params
      ? fallback.replace(/{{(\w+)}}/g, (match, name) =>
          name in params ? String(params[name]) : match
        )
      : fallback,
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return { onUploadSuccess, onStart, onEnd };
};

const completeWithNoAssembly = async (transloadit: unknown) => {
  const callbacks = renderUploader();
  await act(async () => {});
  const uppy = h.instances[0];
  await act(async () => {
    await uppy.emit('file-added', {
      id: 'file-1',
      name: 'a.png',
      type: 'image/png',
      size: 10,
    });
  });
  expect(h.locked).toBe(true);
  await act(async () => {
    await uppy.emit('complete', {
      successful: [
        {
          id: 'file-1',
          meta: { addedOrder: '0' },
          response: { body: {} },
        },
      ],
      failed: [],
      transloadit,
    });
  });
  return callbacks;
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.fetch.mockReset();
  h.pendingOperations.clear();
  h.locked = false;
  h.toast.mockReset();
  h.fetch.mockImplementation(async (url: string) => {
    if (url === '/files/limits') {
      return { json: async () => limits };
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader with no Transloadit assembly', () => {
  it('releases the composer lock when the plugin completes with an empty assembly list', async () => {
    const { onUploadSuccess, onEnd } = await completeWithNoAssembly([]);

    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith('Upload failed', 'warning');
    expect(
      h.fetch.mock.calls.filter(([url]) => url === '/files/save-media')
    ).toHaveLength(0);
  });

  it('releases the composer lock when the completion has no transloadit field', async () => {
    const { onUploadSuccess, onEnd } = await completeWithNoAssembly(undefined);

    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith('Upload failed', 'warning');
    expect(
      h.fetch.mock.calls.filter(([url]) => url === '/files/save-media')
    ).toHaveLength(0);
  });
});
