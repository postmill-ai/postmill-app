import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
  lockOwners: [] as string[],
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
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

    once(event: string, handler: (...args: any[]) => any) {
      const wrapped = (...args: any[]) => {
        this.handlers.set(
          event,
          (this.handlers.get(event) || []).filter((item) => item !== wrapped)
        );
        return handler(...args);
      };
      return this.on(event, wrapped);
    }

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
    log() {}
    info() {}
    iteratePlugins() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] as never[], currentUploads: {} };
    }

    setState() {}

    getPlugin(): undefined {
      return undefined;
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      this.files[id] = { ...file, id };
      // The real Uppy emits `file-added`; the uploader raises the composer
      // lock from that handler, so the release assertions below need it.
      for (const handler of this.handlers.get('file-added') || []) {
        handler(this.files[id]);
      }
      return id;
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    clear() {
      this.files = {};
    }

    cancelAll() {}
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
  // Mirror i18next interpolation so the spec proves the file name reaches the
  // user instead of being swallowed by the template.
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
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: (owner: string) => {
        if (!h.lockOwners.includes(owner)) h.lockOwners.push(owner);
        h.locked = true;
      },
      releaseLock: (owner: string) => {
        h.lockOwners = h.lockOwners.filter((id) => id !== owner);
        h.locked = h.lockOwners.length > 0;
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

// Transloadit's `complete` result: one entry per exported result under
// transloadit[0].results, carrying the export URL and the original add order.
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

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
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

const addFiles = (uppy: any, names: string[]) => {
  act(() => {
    for (const name of names) {
      uppy.addFile({ name, size: 10, type: 'image/png', id: `file-${name}` });
    }
  });
};

const runBatch = async (uppy: any, names: string[]) => {
  await act(async () => {
    await uppy.emit('complete', completeBatch(names));
  });
};

const response = (body: unknown) => ({
  ok: true,
  status: 200,
  json: vi.fn(async () => body),
});

const networkError = () => Promise.reject(new TypeError('Failed to fetch'));

const limitsResponse = () =>
  Promise.resolve({
    ok: true,
    json: async () => ({
      maxBytes: 1024 * 1024 * 1024,
      image: { maxBytes: 50 * 1024 * 1024 },
      video: { maxBytes: 1024 * 1024 * 1024 },
      audio: { maxBytes: 50 * 1024 * 1024 },
      document: { maxBytes: 50 * 1024 * 1024 },
    }),
  });

// Route /files/limits to a benign response and let the test decide what each
// /files/save-media call answers.
const useSaveMedia = (
  save: (body: { name: string; path: string }) => Promise<any>
) => {
  h.fetch = vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') return limitsResponse();
    if (url === '/files/save-media') {
      return save(JSON.parse(String(init?.body)));
    }
    return Promise.resolve({ json: async () => ({}) });
  });
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.locked = false;
  h.lockOwners = [];
  h.toast.mockReset();
  useSaveMedia(async ({ name }) => response(savedMedia(name)));
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader settled save-media failures (KAN-1861)', () => {
  it('delivers the rows that persisted when a sibling save rejects', async () => {
    useSaveMedia(async ({ name }) => {
      if (name === 'a.png') return networkError();
      return response(savedMedia(name));
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess, onEnd } =
      renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    expect(h.locked).toBe(true);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-b.png', path: '/uploads/b.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png', path: '/uploads/b.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: a.png',
      'warning'
    );
    // The warning is emitted after the host callbacks inside the completion
    // finally block, so a throwing callback cannot suppress it and a host
    // success toast cannot overwrite it.
    expect(onUploadSuccess.mock.invocationCallOrder[0]).toBeLessThan(
      h.toast.mock.invocationCallOrder[0]
    );
    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalled();
  });

  it('still emits the save warning after the host callback throws', async () => {
    useSaveMedia(async ({ name }) => {
      if (name === 'a.png') return networkError();
      return response(savedMedia(name));
    });

    const { uppy, onUploadSuccess, onEnd } = renderUploader();
    onUploadSuccess.mockImplementation(() => {
      throw new Error('host callback failed');
    });
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    let completionError: unknown;
    await act(async () => {
      try {
        await uppy.emit('complete', completeBatch(['a.png', 'b.png']));
      } catch (error) {
        completionError = error;
      }
    });

    expect(completionError).toBeInstanceOf(Error);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png', path: '/uploads/b.png' }),
    ]);
    // Host delivery is attempted before the warning, and a throwing callback
    // must not prevent the warning from being emitted last.
    expect(h.toast).toHaveBeenLastCalledWith(
      'Saved 1 of 2 files. Could not save: a.png',
      'warning'
    );
    const toastOrder = h.toast.mock.invocationCallOrder;
    expect(onUploadSuccess.mock.invocationCallOrder[0]).toBeLessThan(
      toastOrder[toastOrder.length - 1]
    );
    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalled();
  });

  it('releases the lock and warns when every save rejects', async () => {
    useSaveMedia(async () => networkError());

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not save: a.png, b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('warns about a single file that could not be confirmed', async () => {
    useSaveMedia(async () => networkError());

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png']);
    await runBatch(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('treats a body that fails to parse as unconfirmed', async () => {
    useSaveMedia(async ({ name }) =>
      name === 'a.png'
        ? { ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')) }
        : response(savedMedia(name))
    );

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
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

  it('delivers persisted siblings in add order when saves settle out of order', async () => {
    let resolveA: (value: any) => void = () => {};
    let rejectB: (reason: any) => void = () => {};
    let resolveC: (value: any) => void = () => {};
    useSaveMedia(
      ({ name }) =>
        new Promise((resolve, reject) => {
          if (name === 'a.png') resolveA = resolve;
          if (name === 'b.png') rejectB = reject;
          if (name === 'c.png') resolveC = resolve;
        })
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png', 'c.png']);
    await act(async () => {
      const completed = uppy.emit('complete', completeBatch(['a.png', 'b.png', 'c.png']));
      resolveC(response(savedMedia('c.png')));
      rejectB(new TypeError('Failed to fetch'));
      resolveA(response(savedMedia('a.png')));
      await completed;
    });

    expect(
      onFileUploadSuccess.mock.calls.map(([row]) => row.id)
    ).toEqual(['media-a.png', 'media-c.png']);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-c.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not save: b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('combines a refused save and a rejected save in one warning', async () => {
    useSaveMedia(async ({ name }) => {
      if (name === 'a.png') return networkError();
      if (name === 'b.png') {
        return {
          ok: false,
          status: 402,
          json: vi.fn(async () => ({ message: 'Payment required' })),
        };
      }
      return response(savedMedia(name));
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess, onEnd } =
      renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png', 'c.png']);
    await runBatch(uppy, ['a.png', 'b.png', 'c.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-c.png', path: '/uploads/c.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-c.png', path: '/uploads/c.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 3 files. Could not save: a.png, b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalled();
  });

  it('confirms a fully successful batch without a warning', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(
      onFileUploadSuccess.mock.calls.map(([row]) => row.id)
    ).toEqual(['media-a.png', 'media-b.png']);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });
});
