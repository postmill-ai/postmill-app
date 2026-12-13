import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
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
    selector({ setLocked: h.setLocked }),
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

import {
  SAVE_MEDIA_LOOKUP_TIMEOUT_MS,
  useUppyUploader,
} from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const jsonResponse = (body: Record<string, unknown>) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const nonJsonResponse = () => ({
  ok: true,
  status: 200,
  json: async () => {
    throw new SyntaxError('Unexpected token < in JSON at position 0');
  },
});

// A refused save-media call: the body is a readable JSON error envelope, so
// `.json()` resolves even though the response is not a saved File row.
const errorResponse = (status: number, message: string) => ({
  ok: false,
  status,
  json: async () => ({ message, statusCode: status }),
});

const searchResponse = (rows: unknown[]) => ({
  ok: true,
  status: 200,
  json: async () => rows,
});

const searchFailure = () => ({
  ok: false,
  status: 503,
  json: async () => ({ message: 'Service unavailable' }),
});

const transloaditBatch = (
  files: { id: string; name: string; order: number }[]
) => ({
  successful: files.map(({ id, order }) => ({
    id,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [],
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

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
});

// The row the server persisted for a Transloadit artifact: save-media stores
// the artifact URL as the File.path.
const persistedMedia = (name: string) => ({
  ...savedMedia(name),
  path: `https://cdn.test/${name}`,
});

type SaveHandler = (name: string) => Promise<any> | any;

const saveByName = (
  handler: SaveHandler,
  search?: (name: string) => Promise<any> | any
) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return { json: async () => limits };
    }
    if (url.startsWith('/files/search?')) {
      const name = new URL(url, 'http://backend.test').searchParams.get('q') || '';
      return search ? search(name) : searchResponse([]);
    }
    const { name } = JSON.parse(String(init?.body));
    return handler(name);
  });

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

const completeBatch = async (
  files: { id: string; name: string; order: number }[]
) => {
  const { onUploadSuccess, onEnd } = renderUploader();
  await act(async () => {});
  const uppy = h.instances[0];
  await act(async () => {
    await uppy.emit('complete', transloaditBatch(files));
  });
  return { onUploadSuccess, onEnd };
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.fetch = saveByName((name) => jsonResponse(savedMedia(name)));
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit save-media settlement', () => {
  it('confirms every row when all save-media calls resolve', async () => {
    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('keeps the rows that saved when another save rejects', async () => {
    h.fetch = saveByName((name) => {
      if (name === 'b.png') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return jsonResponse(savedMedia(name));
    });

    const { onUploadSuccess, onEnd } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
      { id: 'file-3', name: 'c.png', order: 2 },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-c.png' }),
    ]);
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(onEnd).toHaveBeenCalled();
    expect(h.fetch).toHaveBeenCalledWith('/files/search?q=b.png');
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not confirm: b.png. Check your Files library before uploading them again — they may already be there.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('keeps the rows that saved when a 2xx body is not JSON', async () => {
    h.fetch = saveByName((name) =>
      name === 'b.png' ? nonJsonResponse() : jsonResponse(savedMedia(name))
    );

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
      { id: 'file-3', name: 'c.png', order: 2 },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-c.png' }),
    ]);
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not confirm: b.png. Check your Files library before uploading them again — they may already be there.',
      'warning',
      '/files',
      'Files'
    );
  });

  it.each([400, 404, 500])(
    'does not confirm a readable %i error envelope as saved media',
    async (status) => {
      h.fetch = saveByName((name) =>
        name === 'b.png'
          ? errorResponse(status, 'Invalid storage path')
          : jsonResponse(savedMedia(name))
      );

      const { onUploadSuccess } = await completeBatch([
        { id: 'file-1', name: 'a.png', order: 0 },
        { id: 'file-2', name: 'b.png', order: 1 },
        { id: 'file-3', name: 'c.png', order: 2 },
      ]);

      // The error envelope must never reach onUploadSuccess as a media row.
      expect(onUploadSuccess).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'media-a.png' }),
        expect.objectContaining({ id: 'media-c.png' }),
      ]);
      expect(h.fetch).toHaveBeenCalledWith('/files/search?q=b.png');
      expect(h.toast).toHaveBeenCalledWith(
        'Saved 2 of 3 files. Could not confirm: b.png. Check your Files library before uploading them again — they may already be there.',
        'warning',
        '/files',
        'Files'
      );
    }
  );

  it('does not confirm a non-OK response as media when no row was persisted', async () => {
    h.fetch = saveByName(() => errorResponse(400, 'Invalid storage path'));

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('surfaces a row persisted before a non-OK response', async () => {
    h.fetch = saveByName(
      (name) =>
        name === 'b.png'
          ? errorResponse(500, 'Internal server error')
          : jsonResponse(savedMedia(name)),
      (name) => searchResponse([persistedMedia(name)])
    );

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    // The insert committed before the error, so the persisted row is confirmed
    // and the user is not warned about a file that is already in the library.
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('surfaces a row persisted by a save whose 2xx body cannot be parsed', async () => {
    h.fetch = saveByName(
      (name) =>
        name === 'b.png' ? nonJsonResponse() : jsonResponse(savedMedia(name)),
      (name) => searchResponse([persistedMedia(name)])
    );

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    // The rejected call's row already committed server-side, so it is confirmed
    // to the composer and the user is not told the save failed.
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('surfaces a row persisted before a dropped connection', async () => {
    h.fetch = saveByName(
      (name) => {
        if (name === 'b.png') {
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        return jsonResponse(savedMedia(name));
      },
      (name) => searchResponse([persistedMedia(name)])
    );

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('does not confirm a same-named row whose artifact path differs', async () => {
    h.fetch = saveByName(
      () => Promise.reject(new TypeError('Failed to fetch')),
      (name) =>
        searchResponse([{ ...savedMedia(name), path: 'https://cdn.test/other.png' }])
    );

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('reports a single unconfirmed save without confirming an empty batch', async () => {
    h.fetch = saveByName(() => Promise.reject(new TypeError('Failed to fetch')));

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('reports every file as unconfirmed when the library lookup fails', async () => {
    h.fetch = saveByName(
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => searchFailure()
    );

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not confirm: a.png, b.png. Check your Files library before uploading them again — they may already be there.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('reports every file as unconfirmed when the library lookup throws', async () => {
    h.fetch = saveByName(
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => {
        throw new TypeError('Failed to fetch');
      }
    );

    const { onUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not confirm: a.png, b.png. Check your Files library before uploading them again — they may already be there.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('unlocks and reports unconfirmed when the library lookup never settles', async () => {
    vi.useFakeTimers();
    try {
      h.fetch = saveByName(
        () => Promise.reject(new TypeError('Failed to fetch')),
        // A stalled lookup: neither resolves nor rejects.
        () => new Promise(() => {})
      );

      const { onUploadSuccess, onEnd } = renderUploader();
      await act(async () => {});

      const uppy = h.instances[0];
      let completion: Promise<unknown> | undefined;
      act(() => {
        completion = uppy.emit(
          'complete',
          transloaditBatch([{ id: 'file-1', name: 'a.png', order: 0 }])
        );
      });

      // The save rejected and the probe is hanging: nothing has been reported
      // yet, and the uploader is still locked.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(h.setLocked).not.toHaveBeenCalledWith(false);
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(h.toast).not.toHaveBeenCalled();

      // The bounded probe times out; the completion handler still finishes.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SAVE_MEDIA_LOOKUP_TIMEOUT_MS);
        await completion;
      });

      expect(h.setLocked).toHaveBeenLastCalledWith(false);
      expect(onEnd).toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(h.toast).toHaveBeenCalledWith(
        'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
        'warning',
        '/files',
        'Files'
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
