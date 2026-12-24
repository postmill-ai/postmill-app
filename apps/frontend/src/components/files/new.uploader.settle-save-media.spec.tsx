import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from '@postmill-ai/helpers/utils/custom.fetch.func';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
  toast: vi.fn(),
  dialog: vi.fn(),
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
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
    setState() {}
    iteratePlugins() {}
    once() {
      return this;
    }
    upload() {
      return Promise.resolve();
    }
    log() {}
    info() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] as never[], currentUploads: {} };
    }

    getPlugin(): undefined {
      return undefined;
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
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({
    plugin: class {},
    options: {},
  }),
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
    (_key: string, fallback?: string, params?: Record<string, unknown>) => {
      if (!params) return fallback;
      return String(fallback || _key).replace(/{{(\w+)}}/g, (match, name) => {
        if (!(name in params)) return match;
        return String(params[name]);
      });
    },
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: () => {
        h.locked = true;
      },
      releaseLock: () => {
        h.locked = false;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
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

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return { uppy: h.instances[0], onUploadSuccess, onEnd };
};

const addFiles = (uppy: any, names: string[]) => {
  act(() => {
    for (const name of names) {
      uppy.addFile({
        name,
        size: 10,
        type: 'image/png',
        id: `file-${name}`,
      });
    }
  });
};

const runBatch = async (uppy: any, names: string[]) => {
  await act(async () => {
    await uppy.emit('complete', completeBatch(names));
  });
};

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null as null,
  type: 'image',
});

beforeEach(() => {
  h.instances = [];
  h.locked = false;
  h.toast.mockReset();
  h.dialog.mockReset();
  h.fetch = null;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useUppyUploader save-media settlement', () => {
  it('settles an accepted 402 payment prompt, warns, and releases the lock', async () => {
    // Drive the real fetch wrapper exactly like LayoutContext does: the payment
    // prompt was handled, so afterRequest returns false.
    h.fetch = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest: async (_url, _options, response) => {
        if (response.status !== 402) return true;
        const { message } = await response.clone().json();
        return h.dialog(message);
      },
    });
    h.dialog.mockResolvedValueOnce(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/files/limits')) {
          return jsonResponse(200, limits);
        }
        const { name } = JSON.parse(String(init?.body));
        return jsonResponse(402, {
          statusCode: 402,
          message: `Hosted storage limit reached for ${name}.`,
        });
      })
    );

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png']);
    await runBatch(uppy, ['a.png']);

    expect(h.dialog).toHaveBeenCalledWith('Hosted storage limit reached for a.png.');
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('settles every refused save in a batch and names them all', async () => {
    h.fetch = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest: async (_url, _options, response) => {
        if (response.status !== 406) return true;
        // The finish-trial dialog returns false after it has handled the refusal.
        return h.dialog('finish-trial');
      },
    });
    h.dialog.mockResolvedValueOnce(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).endsWith('/files/limits')) {
          return jsonResponse(200, limits);
        }
        return jsonResponse(406, { message: 'Finish the trial.' });
      })
    );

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

  it('delivers the rows that saved, warns with the refused name, and unlocks', async () => {
    h.fetch = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest: async () => true,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/files/limits')) {
          return jsonResponse(200, limits);
        }
        const { name } = JSON.parse(String(init?.body));
        return name === 'b.png'
          ? jsonResponse(500, { statusCode: 500, message: 'copy failed' })
          : jsonResponse(200, savedMedia(name));
      })
    );

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('settles a rejected save so the other rows still save and the lock clears', async () => {
    h.fetch = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest: async () => true,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/files/limits')) {
          return jsonResponse(200, limits);
        }
        const { name } = JSON.parse(String(init?.body));
        if (name === 'b.png') throw new TypeError('Failed to fetch');
        return jsonResponse(200, savedMedia(name));
      })
    );

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('releases the lock and warns even when the host callback throws', async () => {
    h.fetch = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest: async () => true,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/files/limits')) {
          return jsonResponse(200, limits);
        }
        const { name } = JSON.parse(String(init?.body));
        return name === 'b.png'
          ? jsonResponse(400, { message: 'bad request' })
          : jsonResponse(200, savedMedia(name));
      })
    );

    const onUploadSuccess = vi.fn(() => {
      throw new Error('host blew up');
    });
    renderHook(() =>
      useUppyUploader({
        onUploadSuccess,
        onStart: vi.fn(),
        onEnd: vi.fn(),
        allowedFileTypes: 'image/*',
      })
    );
    const uppy = h.instances[0];
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await act(async () => {
      await uppy.emit('complete', completeBatch(['a.png', 'b.png'])).catch(() => {});
    });

    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });
});
