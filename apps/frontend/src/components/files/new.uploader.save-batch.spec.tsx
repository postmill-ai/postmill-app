import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flushNoWorkspaceSavedMedia,
  navigateToNoWorkspace,
  readNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class BasePlugin {}

  class Uppy {
    handlers: Record<string, ((...args: any[]) => any)[]> = {};

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}

    use() {}

    on(event: string, callback: (...args: any[]) => any) {
      (this.handlers[event] ||= []).push(callback);
    }

    once(event: string, callback: (...args: any[]) => any) {
      this.on(event, callback);
    }

    removeFile() {}

    setFileMeta() {}

    setFileState() {}

    setOptions() {}

    setState() {}

    info() {}

    iteratePlugins() {}

    getFiles(): never[] {
      return [];
    }

    getState() {
      return { files: {}, info: [] as never[] };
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
  Dashboard: (): null => null,
}));

vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class Plugin {}, options: {} }),
}));

vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: () => {},
}));

vi.mock(
  '@postmill-ai/frontend/components/media-tools/designer/read-error-message',
  () => ({
    readErrorMessage: (_response: unknown, fallback: string) => fallback,
  })
);

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: ['transloadit-key'],
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: vi.fn(),
      releaseLock: () => h.setLocked(false),
    }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { useUppyUploader } from './new.uploader';

const originalLocation = window.location;
let fakeLocation: { pathname: string; href: string };

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const transloaditBatch = (files: { name: string; order: number }[]) => ({
  successful: files.map(({ name, order }) => ({
    id: `file-${order}`,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [] as never[],
  transloadit: [
    {
      results: {
        ':original': files.map(({ name, order }) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: { addedOrder: String(order) },
        })),
      },
    },
  ],
});

const savedRow = (name: string) => ({
  ok: true,
  status: 200,
  json: async () => ({
    id: `media-${name}`,
    name,
    originalName: name,
    path: `/uploads/${name}`,
  }),
});

const limitsResponse = () => ({ ok: true, json: async () => limits });

const saveFetch = (onSave: (name: string) => Promise<any> | any) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return limitsResponse();
    }
    const { name } = JSON.parse(String(init?.body));
    return onSave(name);
  });

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return { onUploadSuccess, onFileUploadSuccess, onStart, onEnd };
};

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  h.instances = [];
  h.setLocked.mockReset();
  window.sessionStorage.clear();
  fakeLocation = { pathname: '/posts/post', href: '' };
  Object.defineProperty(window, 'location', {
    value: fakeLocation,
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  flushNoWorkspaceSavedMedia();
  cleanup();
  window.sessionStorage.clear();
  Object.defineProperty(window, 'location', {
    value: originalLocation,
    writable: true,
    configurable: true,
  });
});

describe('useUppyUploader save-media batch', () => {
  it('delivers a fully saved batch and leaves no saved-media notice', async () => {
    h.fetch = saveFetch((name) => savedRow(name));
    const { onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditBatch([
          { name: 'a.png', order: 0 },
          { name: 'b.png', order: 1 },
        ])
      );
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
      expect.objectContaining({ name: 'b.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(readNoWorkspaceSavedMedia()).toBeNull();
    // The batch settled, so a later NO_WORKSPACE redirect must not report it.
    expect(flushNoWorkspaceSavedMedia()).toBe(0);
    expect(fakeLocation.href).toBe('');
  });

  it('keeps the rows that persisted when a NO_WORKSPACE refusal redirects mid-batch', async () => {
    h.fetch = saveFetch((name) => {
      if (name === 'c.png') {
        // The wrapper runs afterRequest before settling the fetch: for 403
        // NO_WORKSPACE it navigates and flushes the rows that already
        // persisted, then hands the response back to the caller.
        return new Promise((resolve) => {
          queueMicrotask(() => {
            navigateToNoWorkspace();
            resolve({
              ok: false,
              status: 403,
              json: async () => ({ error: 'NO_WORKSPACE' }),
            });
          });
        });
      }
      return savedRow(name);
    });
    renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditBatch([
          { name: 'a.png', order: 0 },
          { name: 'b.png', order: 1 },
          { name: 'c.png', order: 2 },
        ])
      );
    });

    // The two rows that landed before the refusal are reported at the
    // redirect target — not left for manual discovery in Files. The batch
    // settling after the redirect must not clear the flushed handoff.
    expect(fakeLocation.href).toBe('/no-workspace');
    expect(readNoWorkspaceSavedMedia()).toEqual({
      count: 2,
      names: ['a.png', 'b.png'],
    });
  });

  it('reports nothing when the refusal arrives before any row persisted', async () => {
    h.fetch = saveFetch(() => {
      queueMicrotask(() => navigateToNoWorkspace());
      return new Promise(() => {});
    });
    renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    act(() => {
      void uppy.emit(
        'complete',
        transloaditBatch([
          { name: 'a.png', order: 0 },
          { name: 'b.png', order: 1 },
        ])
      );
    });
    await flushMicrotasks();

    expect(fakeLocation.href).toBe('/no-workspace');
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('settles a batch that fails without a workspace redirect', async () => {
    h.fetch = saveFetch((name) => {
      if (name === 'b.png') {
        throw new Error('save failed');
      }
      return savedRow(name);
    });
    renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy
        .emit('complete', transloaditBatch([
          { name: 'a.png', order: 0 },
          { name: 'b.png', order: 1 },
        ]))
        .catch((): undefined => undefined);
    });

    // The failed batch is settled, so its partial rows cannot resurface on a
    // later, unrelated NO_WORKSPACE redirect.
    expect(flushNoWorkspaceSavedMedia()).toBe(0);
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });
});
