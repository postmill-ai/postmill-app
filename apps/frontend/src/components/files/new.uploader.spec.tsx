import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

// A minimal stand-in for Uppy: the hook only registers handlers and builds an
// instance, so recording the handlers is enough to drive `complete` by hand.
const hoisted = vi.hoisted(() => {
  class FakeUppy {
    static instance: FakeUppy;
    handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
    constructor() {
      FakeUppy.instance = this;
    }
    addPreProcessor() {}
    use() {}
    on(event: string, callback: (...args: unknown[]) => unknown) {
      (this.handlers[event] ||= []).push(callback);
    }
    setFileMeta() {}
    getFiles() {
      return [];
    }
    getState() {
      return { files: {} };
    }
    setOptions() {}
    removeFile() {}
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
  useLaunchStore: (selector: (state: { setLocked: () => void }) => unknown) =>
    selector({ setLocked }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

import { useUppyUploader } from './new.uploader';

const renderUploader = (folderId: string | null = null) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const hook = renderHook(() =>
    useUppyUploader({
      folderId,
      allowedFileTypes: 'image/*',
      onUploadSuccess,
      onStart,
      onEnd,
    })
  );
  return { ...hook, onUploadSuccess, onStart, onEnd };
};

const transloaditComplete = (
  items: Array<{
    name: string;
    order?: number;
    // `null` omits the object entirely — Transloadit documents `user_meta` as
    // optional on assembly results.
    userMeta?: Record<string, unknown> | null;
  }>
) => ({
  successful: [],
  transloadit: [
    {
      results: {
        ':original': items.map((item) => ({
          url: `https://cdn.example.com/uploads/${item.name}`,
          name: item.name,
          ...(item.userMeta === null
            ? {}
            : { user_meta: { addedOrder: item.order ?? 0, ...item.userMeta } }),
        })),
      },
    },
  ],
});

const saveBodies = () =>
  mockFetch.mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

beforeEach(() => {
  mockFetch.mockReset();
  toastShow.mockReset();
  setLocked.mockReset();
  mockFetch.mockImplementation((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 'file-1' }) });
  });
});

describe('useUppyUploader — Transloadit saves', () => {
  it('sends the folder the result was uploaded into on every save-media body', async () => {
    renderUploader('folder-7');

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete([{ name: 'asset.jpg', userMeta: { folderId: 'folder-42' } }])
    );

    expect(saveBodies()).toEqual([
      {
        name: 'asset.jpg',
        originalName: 'asset.jpg',
        path: 'https://cdn.example.com/uploads/asset.jpg',
        folderId: 'folder-42',
      },
    ]);
  });

  it('falls back to the open folder when the result carries no folder metadata', async () => {
    renderUploader('folder-7');

    await hoisted.FakeUppy.instance.emit('complete', transloaditComplete([{ name: 'asset.jpg' }]));

    expect(saveBodies()[0]).toMatchObject({ folderId: 'folder-7' });
  });

  it('leaves folderId off the body for a root upload', async () => {
    renderUploader(null);

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete([{ name: 'asset.jpg', userMeta: { folderId: '' } }])
    );

    expect(saveBodies()[0]).toEqual({
      name: 'asset.jpg',
      originalName: 'asset.jpg',
      path: 'https://cdn.example.com/uploads/asset.jpg',
    });
  });

  it('saves a result that omits user_meta in the open folder as order 0', async () => {
    const { onUploadSuccess } = renderUploader('folder-7');
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete([{ name: 'asset.jpg', userMeta: null }])
    );

    // The result still reaches save-media, filed in the open folder, instead
    // of rejecting the completion handler before any save request is sent.
    expect(saveBodies()).toEqual([
      {
        name: 'asset.jpg',
        originalName: 'asset.jpg',
        path: 'https://cdn.example.com/uploads/asset.jpg',
        folderId: 'folder-7',
      },
    ]);
    expect(onUploadSuccess).toHaveBeenCalledWith([{ id: 'file-1' }]);
    expect(toastShow).not.toHaveBeenCalled();
  });

  it('keeps annotated and unannotated results together in add order', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
      }
      const body = JSON.parse(String(init?.body));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ id: `id-${body.name}`, name: body.name }),
      });
    });

    const { onUploadSuccess } = renderUploader('folder-7');
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete([
        { name: 'ordered.png', order: 1, userMeta: { folderId: 'folder-42' } },
        { name: 'unannotated.png', userMeta: null },
      ])
    );

    expect(saveBodies()).toEqual([
      {
        name: 'ordered.png',
        originalName: 'ordered.png',
        path: 'https://cdn.example.com/uploads/ordered.png',
        folderId: 'folder-42',
      },
      {
        name: 'unannotated.png',
        originalName: 'unannotated.png',
        path: 'https://cdn.example.com/uploads/unannotated.png',
        folderId: 'folder-7',
      },
    ]);
    // The unannotated result sorts as order 0, ahead of the annotated one.
    expect(onUploadSuccess.mock.calls[0][0]).toEqual([
      { id: 'id-unannotated.png', name: 'unannotated.png' },
      { id: 'id-ordered.png', name: 'ordered.png' },
    ]);
    expect(toastShow).not.toHaveBeenCalled();
  });

  it('never reports a refused save as a completed upload', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
      }
      return Promise.resolve({
        ok: false,
        status: 502,
        json: async () => ({ statusCode: 502, message: 'destination copy failed' }),
      });
    });

    const { onUploadSuccess, onEnd } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete([{ name: 'asset.jpg', userMeta: { folderId: 'folder-42' } }])
    );

    // The error envelope is not a File row, so the host is never told the
    // upload succeeded and the user gets a sticky notice naming the file.
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(toastShow).toHaveBeenCalledWith(
      expect.stringContaining('asset.jpg'),
      'warning',
      undefined,
      undefined,
      true
    );
    expect(setLocked).toHaveBeenLastCalledWith(false);
    expect(onEnd).toHaveBeenCalled();
  });

  it('treats a 200 response without a saved row as a failure', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ statusCode: 402, message: 'storage quota reached' }),
      });
    });

    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await hoisted.FakeUppy.instance.emit('complete', transloaditComplete([{ name: 'asset.jpg' }]));

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(toastShow).toHaveBeenCalledWith(
      expect.stringContaining('asset.jpg'),
      'warning',
      undefined,
      undefined,
      true
    );
  });

  it('delivers the saved rows and names only the refused files in a partial batch', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
      }
      const body = JSON.parse(String(init?.body));
      if (body.name === 'missing.png') {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: async () => ({ statusCode: 404, message: 'not found' }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ id: `id-${body.name}`, name: body.name }),
      });
    });

    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete([{ name: 'saved.png' }, { name: 'missing.png' }])
    );

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess.mock.calls[0][0]).toEqual([
      { id: 'id-saved.png', name: 'saved.png' },
    ]);
    expect(toastShow).toHaveBeenCalledTimes(1);
    expect(toastShow.mock.calls[0][0]).toContain('missing.png');
    expect(toastShow.mock.calls[0][0]).not.toContain('saved.png');
    expect(toastShow.mock.calls[0]).toContain('warning');
    expect(toastShow.mock.calls[0][4]).toBe(true);
  });

  it('reports a rejected save request without dropping the rest of the batch', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
      }
      const body = JSON.parse(String(init?.body));
      if (body.name === 'flaky.png') {
        return Promise.reject(new Error('connection dropped'));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ id: `id-${body.name}`, name: body.name }),
      });
    });

    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete([{ name: 'ok.png' }, { name: 'flaky.png' }])
    );

    expect(onUploadSuccess.mock.calls[0][0]).toEqual([{ id: 'id-ok.png', name: 'ok.png' }]);
    expect(toastShow).toHaveBeenCalledWith(
      expect.stringContaining('flaky.png'),
      'warning',
      undefined,
      undefined,
      true
    );
  });

  it('confirms a fully successful batch in add order without a warning', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
      }
      const body = JSON.parse(String(init?.body));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ id: `id-${body.name}`, name: body.name }),
      });
    });

    const { onUploadSuccess } = renderUploader();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete([{ name: 'first.png' }, { name: 'second.png' }])
    );

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess.mock.calls[0][0]).toEqual([
      { id: 'id-first.png', name: 'first.png' },
      { id: 'id-second.png', name: 'second.png' },
    ]);
    expect(toastShow).not.toHaveBeenCalled();
  });
});
