import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Transloadit path persists each assembly artifact through
// `POST /files/save-media` after Uppy has already reported `complete`. These
// tests drive that handler directly with a fake Uppy instance so a rejected
// save is deterministic.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as any,
  locked: false,
  lockOwners: new Set<string>(),
  toasts: [] as any[][],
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

    addPreProcessor() {}
    use() {}
    iteratePlugins() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
    log() {}
    info() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id };
      this.files[id] = stored;
      this.emit('file-added', stored);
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
vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: (): undefined => undefined,
}));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: ['transloadit-key', 'template-id'],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({
    show: (...args: any[]) => {
      h.toasts.push(args);
    },
  }),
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
  useLaunchStore: (selector: (state: any) => any) =>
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

const limits = {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 10 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
};

const file = (name: string) => ({ name, size: 10, type: 'image/png' });

const completeResult = (names: string[]) => ({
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

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  type: 'image',
});

const rendered = () => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  const onStart = vi.fn();
  const hook = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
      folderId: null,
    })
  );
  return {
    ...hook,
    uppy: h.instances[0],
    onUploadSuccess,
    onFileUploadSuccess,
    onEnd,
    onStart,
  };
};

const queue = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile({ ...file(name), id: `file-${name}` });
  });
  return id;
};

const limitsResponse = () =>
  Promise.resolve({ ok: true, status: 200, json: async () => limits });

beforeEach(() => {
  h.instances = [];
  h.locked = false;
  h.lockOwners = new Set();
  h.toasts = [];
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/limits') {
      return limitsResponse();
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => savedMedia('unexpected.png'),
    });
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useUppyUploader Transloadit save-media failures', () => {
  it('releases the composer lock and warns when a save-media POST rejects', async () => {
    const { uppy, onUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string) => {
      if (url === '/files/limits') return limitsResponse();
      return Promise.reject(new TypeError('Failed to fetch'));
    });

    queue(uppy, 'a.png');
    expect(h.locked).toBe(true);

    await act(async () => {
      await uppy.emit('complete', completeResult(['a.png']));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      ['Could not save the uploaded media "a.png".', 'warning'],
    ]);
    expect(h.locked).toBe(false);
  });

  it('releases the composer lock when a save-media response body is not JSON', async () => {
    const { uppy, onUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string) => {
      if (url === '/files/limits') return limitsResponse();
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      });
    });

    queue(uppy, 'a.png');

    await act(async () => {
      await uppy.emit('complete', completeResult(['a.png']));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      [
        'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
        'warning',
        '/files',
        'Files',
      ],
    ]);
    expect(h.locked).toBe(false);
  });

  it('releases the composer lock when every save in a batch rejects', async () => {
    const { uppy, onUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') return Promise.reject(new TypeError('offline'));
      return Promise.reject(new Error('unexpected'));
    });

    queue(uppy, 'a.png');
    queue(uppy, 'b.png');

    await act(async () => {
      await uppy.emit('complete', completeResult(['a.png', 'b.png']));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      ['Saved 0 of 2 files. Could not save: a.png, b.png', 'warning'],
    ]);
    expect(h.locked).toBe(false);
  });

  it('still delivers sorted media and releases the lock when every save succeeds', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string, options?: { body?: string }) => {
      if (url === '/files/limits') return limitsResponse();
      const body = JSON.parse(options?.body ?? '{}');
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => savedMedia(body.name),
      });
    });

    queue(uppy, 'b.png');
    queue(uppy, 'a.png');
    h.locked = true;

    await act(async () => {
      await uppy.emit('complete', completeResult(['b.png', 'a.png']));
    });

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'b.png' }),
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.toasts).toEqual([]);
    expect(h.locked).toBe(false);
  });
});
