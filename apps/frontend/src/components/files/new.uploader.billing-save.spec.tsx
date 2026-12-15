import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  uppy: [] as any[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  saveInits: [] as any[],
  locked: false,
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();

    constructor() {
      h.uppy.push(this);
    }

    on(event: string, handler: (...args: any[]) => any) {
      const handlers = this.handlers.get(event) || [];
      handlers.push(handler);
      this.handlers.set(event, handlers);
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

    getFiles() {
      return [];
    }

    getState() {
      return { files: {}, info: [] };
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
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: ['transloadit-key'],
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
  useLaunchStore:
    (selector: (state: { setLocked: (locked: boolean) => void }) => unknown) =>
      selector({
        setLocked: (locked: boolean) => {
          h.locked = locked;
        },
      }),
}));

import { useUppyUploader } from './new.uploader';

const savedFile = (name: string) => ({
  id: `file-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  type: 'image',
});

const completeBatch = (names: string[]) => ({
  successful: [],
  failed: [],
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

const response = (ok: boolean, status: number, body?: unknown) => ({
  ok,
  status,
  json: vi.fn(async () => body),
});

const limits = response(true, 200, {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 10 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
});

const useSaveMedia = (
  save: (artifact: { name: string; path: string }) => Promise<any>
) => {
  h.fetch = vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') return Promise.resolve(limits);
    if (url === '/files/save-media') {
      h.saveInits.push(init);
      return save(JSON.parse(String(init?.body)));
    }
    return Promise.resolve(response(true, 200, {}));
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
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes: 'image/*',
    })
  );
  return { uppy: h.uppy[0], onUploadSuccess, onFileUploadSuccess };
};

const runComplete = async (uppy: any, names: string[]) => {
  h.locked = true;
  await act(async () => {
    await uppy.emit('complete', completeBatch(names));
  });
};

beforeEach(() => {
  h.uppy = [];
  h.saveInits = [];
  h.locked = false;
  h.toast.mockReset();
  useSaveMedia(async ({ name }) => response(true, 200, savedFile(name)));
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader save-media refusals (KAN-2098)', () => {
  it('releases the lock and keeps persisted siblings when a 402 is handled', async () => {
    useSaveMedia(async ({ name }) =>
      name === 'b.png'
        ? response(false, 402, { message: 'Storage limit reached.' })
        : response(true, 200, savedFile(name))
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    await runComplete(uppy, ['a.png', 'b.png', 'c.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onFileUploadSuccess.mock.calls.map(([file]) => file.name)).toEqual([
      'a.png',
      'c.png',
    ]);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      savedFile('a.png'),
      savedFile('c.png'),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not save: b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
    // The save loop must opt in to settling a handled refusal; otherwise a
    // "Move to billing" 402 would keep its requests pending forever again.
    expect(h.saveInits).toHaveLength(3);
    expect(
      h.saveInits.every((init) => init.settleOnHandledResponse === true)
    ).toBe(true);
  });

  it('settles a fully refused batch without handing the error envelope to the composer', async () => {
    useSaveMedia(async () =>
      response(false, 402, { message: 'Storage limit reached.' })
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    await runComplete(uppy, ['a.png', 'b.png']);

    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not save: a.png, b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('releases the lock when a save request rejects', async () => {
    useSaveMedia(async ({ name }) => {
      if (name === 'b.png') throw new Error('offline');
      return response(true, 200, savedFile(name));
    });

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    await runComplete(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([savedFile('a.png')]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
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
      ).rejects.toThrow('host callback failed');
    });

    expect(h.locked).toBe(false);
  });
});
