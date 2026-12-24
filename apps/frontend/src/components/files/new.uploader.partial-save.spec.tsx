import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// Capture the handlers Uppy registers so the spec can drive a `complete` event
// without a real upload. `handlers` is module-scoped because the mocked Uppy
// constructor is created once per test module.
const handlers: Record<string, Array<(payload: any) => any>> = {};
const removeFile = vi.fn();
const info = vi.fn();

vi.mock('@uppy/core', () => {
  class FakeUppy {
    addPreProcessor() {}
    use() {}
    on(event: string, callback: (payload: any) => any) {
      (handlers[event] ||= []).push(callback);
    }
    once(event: string, callback: (payload: any) => any) {
      (handlers[event] ||= []).push(callback);
    }
    getState() {
      return { files: {} };
    }
    getFiles(): never[] {
      return [];
    }
    iteratePlugins() {}
    setFileMeta() {}
    cancelAll() {}
    removeFile(...args: any[]) {
      removeFile(...args);
    }
    info(...args: any[]) {
      info(...args);
    }
    log() {}
    clear() {}
  }

  return { default: FakeUppy, BasePlugin: class {} };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {},
}));

vi.mock('@uppy/react', () => ({
  Dashboard: (): null => null,
}));

vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: ['key', 'template'],
  }),
}));

const setLocked = vi.fn();
const lockOwners: string[] = [];
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => unknown) =>
    selector({
      acquireLock: (owner: string) => {
        if (!lockOwners.includes(owner)) lockOwners.push(owner);
      },
      releaseLock: (owner: string) => {
        const idx = lockOwners.indexOf(owner);
        if (idx >= 0) lockOwners.splice(idx, 1);
        if (lockOwners.length === 0) setLocked(false);
      },
    }),
}));

const toastShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, any>) => {
    if (!vars) {
      return fallback;
    }
    return Object.entries(vars)
      .filter(([key]) => key !== 'interpolation')
      .reduce(
        (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
        fallback
      );
  },
}));

const mockFetch = vi.fn();

import { useUppyUploader } from './new.uploader';

const LIMITS = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

function transloaditResult(items: Array<{ name: string; order: number }>) {
  return {
    successful: items.map((item, index) => ({
      id: `uppy-${index}`,
      meta: { addedOrder: item.order },
    })),
    transloadit: [
      {
        results: {
          ':original': items.map((item) => ({
            url: `https://cdn.test/${item.name}`,
            name: item.name,
            user_meta: { addedOrder: item.order },
          })),
        },
      },
    ],
  } as any;
}

function renderUploader() {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const hook = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );

  return { ...hook, onUploadSuccess, onFileUploadSuccess, onStart, onEnd };
}

async function complete(result: any) {
  let failure: unknown;
  await act(async () => {
    try {
      await handlers.complete[0](result);
    } catch (error) {
      failure = error;
    }
  });
  return failure;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(handlers)) {
    delete handlers[key];
  }
  mockFetch.mockImplementation((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve({ ok: true, json: async () => LIMITS });
    }
    return Promise.resolve({ ok: true, json: async () => ({ id: 'file', path: '/uploads/file' }) });
  });
});

describe('useUppyUploader Transloadit save batch', () => {
  it('delivers the files that saved when one save-media call rejects', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, json: async () => LIMITS });
      }

      const body = JSON.parse(String(init?.body));
      if (body.name === 'b.png') {
        return Promise.reject(new Error('connection dropped'));
      }

      return Promise.resolve({
        ok: true,
        json: async () => ({ id: `id-${body.name}`, name: body.name, path: `/uploads/${body.name}` }),
      });
    });

    const { onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await complete(
      transloaditResult([
        { name: 'a.png', order: 0 },
        { name: 'b.png', order: 1 },
        { name: 'c.png', order: 2 },
      ])
    );

    // The successful rows are handed to the composer/file manager in order,
    // even though the Promise.all-style batch had one rejection.
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess.mock.calls[0][0]).toEqual([
      { id: 'id-a.png', name: 'a.png', path: '/uploads/a.png' },
      { id: 'id-c.png', name: 'c.png', path: '/uploads/c.png' },
    ]);
    expect(onFileUploadSuccess.mock.calls.map((call) => call[0])).toEqual([
      { id: 'id-a.png', name: 'a.png', path: '/uploads/a.png' },
      { id: 'id-c.png', name: 'c.png', path: '/uploads/c.png' },
    ]);
    // The failed file is reported and the lock is released.
    expect(toastShow).toHaveBeenCalledWith(
      expect.stringContaining('b.png'),
      'warning'
    );
    expect(setLocked).toHaveBeenLastCalledWith(false);
  });

  it('reports every failed file and releases the lock when the whole batch rejects', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, json: async () => LIMITS });
      }
      return Promise.reject(new Error('connection dropped'));
    });

    const { onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await complete(
      transloaditResult([
        { name: 'a.png', order: 0 },
        { name: 'b.png', order: 1 },
      ])
    );

    // Never confirm an empty batch to the host.
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(toastShow).toHaveBeenCalledWith(
      expect.stringMatching(/a\.png.*b\.png|b\.png.*a\.png/),
      'warning'
    );
    expect(setLocked).toHaveBeenLastCalledWith(false);
  });

  it('delivers the saved rows when one response body is unreadable', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, json: async () => LIMITS });
      }

      const body = JSON.parse(String(init?.body));
      if (body.name === 'b.png') {
        // A non-JSON error page makes `response.json()` reject.
        return Promise.resolve({
          ok: false,
          status: 502,
          json: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        });
      }

      return Promise.resolve({
        ok: true,
        json: async () => ({ id: `id-${body.name}`, name: body.name, path: `/uploads/${body.name}` }),
      });
    });

    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await complete(
      transloaditResult([
        { name: 'a.png', order: 0 },
        { name: 'b.png', order: 1 },
      ])
    );

    expect(onUploadSuccess).toHaveBeenCalledWith([
      { id: 'id-a.png', name: 'a.png', path: '/uploads/a.png' },
    ]);
    expect(toastShow).toHaveBeenCalledWith(
      expect.stringContaining('b.png'),
      'warning'
    );
    expect(setLocked).toHaveBeenLastCalledWith(false);
  });

  it('releases the lock when the completion payload is malformed', async () => {
    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    // No `transloadit` array: reading its results throws before any save.
    await complete({ successful: [{ id: 'uppy-0', meta: { addedOrder: 0 } }] });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(setLocked).toHaveBeenLastCalledWith(false);
    expect(toastShow).toHaveBeenCalledWith(expect.any(String), 'warning');
  });

  it('releases the lock when the host callback throws', async () => {
    const { onUploadSuccess } = renderUploader();
    onUploadSuccess.mockImplementation(() => {
      throw new Error('host callback failed');
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    const failure = await complete(
      transloaditResult([
        { name: 'a.png', order: 0 },
        { name: 'b.png', order: 1 },
      ])
    );

    expect(failure).toBeInstanceOf(Error);
    expect(setLocked).toHaveBeenLastCalledWith(false);
    expect(toastShow).toHaveBeenCalledWith(expect.any(String), 'warning');
  });
});
