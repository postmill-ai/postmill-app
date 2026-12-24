import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: ['transloadit-key'],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
  lockOwners: new Set<string>(),
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();

    constructor() {
      h.instances.push(this);
    }

    on(event: string, handler: (...args: any[]) => any) {
      const list = this.handlers.get(event) || [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }

    once() {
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
    setFileState() {}
    setState() {}
    iteratePlugins() {}
    log() {}
    info() {}
    clear() {}
    removeFile() {}
    cancelAll() {}

    getFiles(): never[] {
      return [];
    }

    getState() {
      return { files: {}, info: [] as never[] };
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
    transloadit: h.transloadit,
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback?: string, params?: Record<string, unknown>) =>
      String(fallback ?? _key).replace(/{{(\w+)}}/g, (match, name) =>
        params && name in params ? String(params[name]) : match
      ),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => unknown) =>
    selector({
      acquireLock: (owner: string) => {
        h.lockOwners.add(owner);
        h.locked = true;
      },
      releaseLock: (owner: string) => {
        h.lockOwners.delete(owner);
        h.locked = h.lockOwners.size > 0;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null as null,
  type: 'image',
});

const completeBatch = (names: string[]) => ({
  successful: names.map((name, order) => ({
    id: `file-${name}`,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [] as never[],
  transloadit: [
    {
      results: {
        ':original': names.map((name, order) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: { addedOrder: String(order) },
        })),
      },
    },
  ],
});

const jsonResponse = (ok: boolean, status: number, body?: unknown) => ({
  ok,
  status,
  json: vi.fn(async () => body),
});

const useSaveMedia = (
  save: (body: { name: string; path: string }) => Promise<any>
) => {
  h.fetch = vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') {
      return Promise.resolve(
        jsonResponse(true, 200, {
          maxBytes: 1024 ** 3,
          image: { maxBytes: 10 * 1024 ** 2 },
          video: { maxBytes: 1024 ** 3 },
          audio: { maxBytes: 50 * 1024 ** 2 },
          document: { maxBytes: 50 * 1024 ** 2 },
        })
      );
    }
    if (url === '/files/save-media') {
      return save(JSON.parse(String(init?.body)));
    }
    return Promise.resolve(jsonResponse(true, 200, {}));
  });
};

const renderUploader = (
  callbacks: {
    onUploadSuccess?: (rows: any[]) => void;
    onFileUploadSuccess?: (row: any) => void;
  } = {}
) => {
  const onUploadSuccess = vi.fn(callbacks.onUploadSuccess);
  const onFileUploadSuccess = vi.fn(callbacks.onFileUploadSuccess);
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return { uppy: h.instances[0], onUploadSuccess, onFileUploadSuccess, onEnd };
};

const runBatch = async (uppy: any, names: string[]) => {
  h.locked = true;
  await act(async () => {
    await uppy.emit('complete', completeBatch(names));
  });
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.locked = false;
  h.lockOwners = new Set();
  h.toast.mockReset();
  useSaveMedia(async ({ name }) => jsonResponse(true, 200, savedMedia(name)));
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader save-media settlement (KAN-2097)', () => {
  it('releases the lock and warns when a handled 402 settles instead of hanging', async () => {
    useSaveMedia(async () =>
      jsonResponse(false, 402, { message: 'Storage limit reached' })
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('treats any handled 406 trial refusal as a failed save', async () => {
    useSaveMedia(async () => jsonResponse(false, 406, {}));

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('keeps the rows that saved when a sibling save is refused', async () => {
    useSaveMedia(async ({ name }) =>
      name === 'a.png'
        ? jsonResponse(false, 402, { message: 'Storage limit reached' })
        : jsonResponse(true, 200, savedMedia(name))
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-b.png' })
    );
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: a.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('treats a rejected save as failed instead of rejecting the whole batch', async () => {
    useSaveMedia(async ({ name }) =>
      name === 'a.png'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : jsonResponse(true, 200, savedMedia(name))
    );

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: a.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('treats an unreadable save body as failed and releases the lock', async () => {
    useSaveMedia(async ({ name }) =>
      name === 'a.png'
        ? {
            ok: true,
            status: 200,
            json: vi.fn(async () => {
              throw new SyntaxError('Unexpected token');
            }),
          }
        : jsonResponse(true, 200, savedMedia(name))
    );

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not confirm: a.png. Check your Files library before uploading them again — they may already be there.',
      'warning',
      '/files',
      'Files'
    );
    expect(h.locked).toBe(false);
  });

  it('confirms a fully successful batch in add order without a warning', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    // Deliberately out of order: the uploader sorts by addedOrder.
    await runBatch(uppy, ['b.png', 'a.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });

  it('releases the lock even when the host success callback throws', async () => {
    const { uppy } = renderUploader({
      onUploadSuccess: () => {
        throw new Error('host callback failed');
      },
    });
    await act(async () => {});

    h.locked = true;
    await act(async () => {
      await expect(
        uppy.emit('complete', completeBatch(['a.png']))
      ).rejects.toBeInstanceOf(Error);
    });

    expect(h.toast).toHaveBeenCalledWith(
      'Uploaded 1 file — Saved to Files',
      'warning',
      '/files',
      'Open in Files',
      true
    );
    expect(h.locked).toBe(false);
  });
});
