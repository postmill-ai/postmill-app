import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const hoisted = vi.hoisted(() => {
  class FakeUppy {
    static instance: FakeUppy;
    handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
    constructor() {
      FakeUppy.instance = this;
    }
    addPreProcessor() {}
    use() {}
    iteratePlugins() {}
    once() {}
    on(event: string, callback: (...args: unknown[]) => unknown) {
      (this.handlers[event] ||= []).push(callback);
    }
    setFileMeta() {}
    getFiles() {
      return [];
    }
    getState() {
      return { files: {}, info: [], currentUploads: {} };
    }

    setState() {}

    getPlugin() {
      return undefined;
    }
    setOptions() {}
    removeFile() {}
    cancelAll() {}
    log() {}
    info() {}
    clear() {}
    async emit(event: string, payload?: unknown) {
      for (const callback of this.handlers[event] || []) {
        await callback(payload);
      }
    }
  }

  const limits = {
    maxBytes: 1024,
    image: { maxBytes: 1024 },
    video: { maxBytes: 1024 },
    audio: { maxBytes: 1024 },
    document: { maxBytes: 1024 },
  };

  return { FakeUppy, limits };
});

vi.mock('@uppy/core', () => ({ default: hoisted.FakeUppy }));
vi.mock('@uppy/compressor', () => ({ default: class {} }));
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: ['auth-key', 'template-id'],
  }),
}));
const toastShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce(
          (text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)),
          fallback
        )
      : fallback,
}));
const setLocked = vi.fn();
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => unknown) =>
    selector({
      acquireLock: () => setLocked(true),
      releaseLock: () => setLocked(false),
    }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

import { useUppyUploader } from './new.uploader';

const renderUploader = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const hook = renderHook(() =>
    useUppyUploader({
      folderId: null,
      allowedFileTypes: 'image/*',
      onUploadSuccess,
      onStart,
      onEnd,
      ...props,
    })
  );
  return { ...hook, onUploadSuccess, onStart, onEnd };
};

const completeWith = (name: string) =>
  hoisted.FakeUppy.instance.emit('complete', {
    successful: [{ id: 'file-0', name, meta: { addedOrder: 0 } }],
    failed: [],
    transloadit: [
      {
        results: {
          ':original': [
            {
              url: `https://cdn.example.com/uploads/${name}`,
              name,
              user_meta: { addedOrder: 0 },
            },
          ],
        },
      },
    ],
  });

const completeWithMany = (names: string[]) =>
  hoisted.FakeUppy.instance.emit('complete', {
    successful: names.map((name, order) => ({
      id: `file-${order}`,
      name,
      meta: { addedOrder: order },
    })),
    failed: [],
    transloadit: [
      {
        results: {
          ':original': names.map((name, order) => ({
            url: `https://cdn.example.com/uploads/${name}`,
            name,
            user_meta: { addedOrder: order },
          })),
        },
      },
    ],
  });

beforeEach(() => {
  mockFetch.mockReset();
  toastShow.mockReset();
  setLocked.mockReset();
  mockFetch.mockImplementation((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 'file-1', path: '/uploads/asset.png' }) });
  });
});

describe('useUppyUploader — durable save-failure notice', () => {
  it('reports a refused save to the notification API and never reports success', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
      }
      if (url === '/notifications/media-save-failed') {
        return Promise.resolve({ ok: true, status: 201, json: async () => ({ success: true }) });
      }
      return Promise.resolve({
        ok: false,
        status: 402,
        json: async () => ({ statusCode: 402, message: 'storage quota reached' }),
      });
    });

    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await completeWith('asset.png');

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        '/notifications/media-save-failed',
        expect.objectContaining({ method: 'POST', keepalive: true })
      )
    );
    const notificationCall = mockFetch.mock.calls.find(
      ([url]: [string]) => url === '/notifications/media-save-failed'
    );
    expect(JSON.parse(String(notificationCall?.[1]?.body))).toEqual({
      files: ['asset.png'],
      total: 1,
      status: 402,
    });
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(toastShow).toHaveBeenCalledWith(
      expect.stringContaining('asset.png'),
      'warning'
    );
  });

  it('does not create a failure notice when the save succeeds', async () => {
    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await completeWith('asset.png');

    expect(onUploadSuccess).toHaveBeenCalledWith([
      { id: 'file-1', path: '/uploads/asset.png' },
    ]);
    expect(
      mockFetch.mock.calls.some(
        ([url]: [string]) => url === '/notifications/media-save-failed'
      )
    ).toBe(false);
  });

  const mockPartialBatch = () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
      }
      if (
        url === '/notifications/media-save-failed' ||
        url === '/notifications/media-saved'
      ) {
        return Promise.resolve({ ok: true, status: 201, json: async () => ({ success: true }) });
      }
      if (url.startsWith('/files/save-attempt/')) {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.name === 'b.png') {
        return Promise.resolve({
          ok: false,
          status: 402,
          json: async () => ({ statusCode: 402, message: 'storage quota reached' }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          id: `media-${body.name}`,
          name: body.name,
          path: `/uploads/${body.name}`,
        }),
      });
    });
  };

  const urls = () => mockFetch.mock.calls.map(([url]: [string]) => url);

  it('does not post a saved-media notice when the host records upload-complete', async () => {
    mockPartialBatch();
    const onUploadFinished = vi.fn();
    renderUploader({ onUploadFinished });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await completeWithMany(['a.png', 'b.png']);

    await waitFor(() => expect(urls()).toContain('/notifications/media-save-failed'));
    expect(onUploadFinished).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'media-a.png', path: '/uploads/a.png' })],
      [expect.objectContaining({ name: 'b.png' })]
    );
    expect(urls()).not.toContain('/notifications/media-saved');
  });

  it('does not post a saved-media notice for a host whose success callback records upload-complete', async () => {
    mockPartialBatch();
    const { onUploadSuccess } = renderUploader({ hostReportsUploadComplete: true });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await completeWithMany(['a.png', 'b.png']);

    await waitFor(() => expect(urls()).toContain('/notifications/media-save-failed'));
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(urls()).not.toContain('/notifications/media-saved');
  });

  it('keeps the saved-media notice for hosts without a completion notice', async () => {
    mockPartialBatch();
    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await completeWithMany(['a.png', 'b.png']);

    await waitFor(() => expect(urls()).toContain('/notifications/media-saved'));
    expect(urls()).toContain('/notifications/media-save-failed');
    const savedCall = mockFetch.mock.calls.find(
      ([url]: [string]) => url === '/notifications/media-saved'
    );
    expect(JSON.parse(String(savedCall?.[1]?.body))).toEqual({
      files: ['a.png'],
      total: 1,
    });
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
  });
});
