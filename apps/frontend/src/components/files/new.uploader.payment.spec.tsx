import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from '@postmill-ai/helpers/utils/custom.fetch.func';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
  toast: vi.fn(),
  onUploadSuccess: vi.fn(),
  onStart: vi.fn(),
  onEnd: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class BasePlugin {}

  class Uppy {
    files: Record<string, any> = {};
    handlers: Record<string, ((...args: any[]) => any)[]> = {};
    plugins: { id: string }[] = [];
    state = { files: this.files, info: [] as any[] };

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}

    cancelAll() {}

    use() {
      // The shipping uploader iterates plugins to wait for pending thumbnails
      // before removing completed files. Keep one non-thumbnail plugin so the
      // deferred-removal path stays exercisable without faking a generator.
      this.plugins.push({ id: 'mock-plugin' });
    }

    iteratePlugins(callback: (plugin: { id: string }) => void) {
      this.plugins.forEach(callback);
    }

    on(event: string, callback: (...args: any[]) => any) {
      (this.handlers[event] ||= []).push(callback);
    }

    once(event: string, callback: (...args: any[]) => any) {
      const wrapper = (...args: any[]) => {
        this.handlers[event] = (this.handlers[event] || []).filter(
          (handler) => handler !== wrapper
        );
        return callback(...args);
      };
      this.on(event, wrapper);
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    setFileMeta() {}

    setFileState() {}

    setState(patch: Record<string, any>) {
      Object.assign(this.state, patch);
    }

    setOptions() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return this.state;
    }

    clear() {}

    log() {}

    info() {}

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
    transloadit: ['transloadit-key'],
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
    selector({ setLocked: h.setLocked }),
}));

vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT: () => (_key: string, fallback: string) => fallback,
  })
);

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const jsonResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// Before the wrapper fix, `afterRequest` returning false produced a promise
// that never settled, so the uploader's save await (and the lock release after
// it) never ran. Fail fast instead of hanging the suite.
const settleWithin = async <T,>(promise: Promise<T>, ms = 500): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('uploader stayed locked')),
          ms
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const transloaditComplete = () => ({
  successful: [
    {
      id: 'file-1',
      meta: { addedOrder: '0' },
      response: { body: {} },
    },
  ],
  failed: [],
  transloadit: [
    {
      results: {
        ':original': [
          {
            url: 'https://cdn.test/photo.png',
            name: 'photo.png',
            user_meta: { addedOrder: '0' },
          },
        ],
      },
    },
  ],
});

beforeEach(() => {
  h.instances = [];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.onUploadSuccess.mockReset();
  h.onStart.mockReset();
  h.onEnd.mockReset();

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/files/limits')) {
        return jsonResponse(200, limits);
      }
      return jsonResponse(402, {
        message: 'Your plan has reached its media storage limit.',
      });
    })
  );

  // The real wrapper + a LayoutContext-style handler: the 402 body is cloned
  // for the billing dialog and afterRequest reports it as handled (false).
  h.fetch = customFetch({
    baseUrl: 'http://backend.test',
    afterRequest: async (_url, _options, response) => {
      if (response.status === 402) {
        await response.clone().json();
        return false;
      }
      return true;
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useUppyUploader handled 402', () => {
  it('settles the save and releases the composer lock after Move to billing', async () => {
    renderHook(() =>
      useUppyUploader({
        onUploadSuccess: h.onUploadSuccess,
        onStart: h.onStart,
        onEnd: h.onEnd,
        allowedFileTypes: 'image/*',
      })
    );
    await act(async () => {});

    const uppy = h.instances[0];
    await act(async () => {
      await settleWithin(uppy.emit('complete', transloaditComplete()));
    });

    // The 402 dialog is the notice; the composer must not stay locked behind a
    // response that never settles.
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.onEnd).toHaveBeenCalled();
  });
});
