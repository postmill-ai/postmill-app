import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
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

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
    iteratePlugins() {}
    once() {}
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
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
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
  // Mirror i18next interpolation so the spec can prove a user-supplied result
  // name is rendered literally rather than swallowed by the template.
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
      setLocked: (locked: boolean) => {
        h.locked = locked;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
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

const response = (options: { ok: boolean; status: number; body: unknown }) => ({
  ok: options.ok,
  status: options.status,
  json: vi.fn(async () => options.body),
});

const refusal = (status: number, body: Record<string, unknown>) =>
  response({ ok: false, status, body });

const limitsResponse = () =>
  Promise.resolve({
    ok: true,
    json: async () => ({
      maxBytes: 1024 * 1024 * 1024,
      image: { maxBytes: 10 * 1024 * 1024 },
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
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.locked = false;
  h.toast.mockReset();
  useSaveMedia(async ({ name }) =>
    response({ ok: true, status: 200, body: savedMedia(name) })
  );
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader save-media refusals (KAN-1843 / KAN-1896)', () => {
  it.each([
    [402, 'Move to billing'],
    [404, 'storage read miss'],
    [406, 'trial dialog'],
    [403, 'NO_WORKSPACE'],
    [429, 'rate limit'],
    [500, 'server error'],
  ])(
    'never hands a settled %i (%s) refusal envelope to the composer',
    async (status) => {
      const envelope = { statusCode: status, message: 'save refused' };
      const refused = refusal(status, envelope);
      h.fetch = vi.fn((url: string) => {
        if (url === '/files/limits') return limitsResponse();
        if (url === '/files/save-media') return Promise.resolve(refused);
        return Promise.resolve({ ok: true, json: async () => ({}) });
      });

      const { uppy, onUploadSuccess, onFileUploadSuccess, onEnd } =
        renderUploader();
      await act(async () => {});

      addFiles(uppy, ['a.png']);
      await runBatch(uppy, ['a.png']);

      // The refusal envelope must not be parsed as saved media, and a batch
      // with nothing saved must not be confirmed to the host.
      expect(refused.json).not.toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(onFileUploadSuccess).not.toHaveBeenCalled();
      expect(h.toast).toHaveBeenCalledWith(
        'Could not save the uploaded media "a.png".',
        'warning'
      );
      expect(h.locked).toBe(false);
      expect(onEnd).toHaveBeenCalled();
    }
  );

  it('delivers only the rows that saved and names every refused file', async () => {
    const refused = refusal(402, { message: 'Payment required' });
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        if (name === 'a.png') return Promise.resolve(refused);
        return Promise.resolve(
          response({ ok: true, status: 200, body: savedMedia(name) })
        );
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(refused.json).not.toHaveBeenCalled();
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
    expect(h.locked).toBe(false);
  });

  it('names a 200 body without an id or path instead of appending it', async () => {
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        // A body the backend cannot have produced for a persisted row is not
        // safe to hand to the composer: previews read `path`, posts need `id`.
        return Promise.resolve(
          response({
            ok: true,
            status: 200,
            body: name === 'a.png' ? {} : savedMedia(name),
          })
        );
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-b.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: a.png',
      'warning'
    );
  });

  it('names a refused file literally and keeps the batch order', async () => {
    const tricky = 'a&b<"c">.png';
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        if (name === tricky) {
          return Promise.resolve(refusal(406, { message: 'Trial required' }));
        }
        return Promise.resolve(
          response({ ok: true, status: 200, body: savedMedia(name) })
        );
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, [tricky, 'b.png', 'c.png']);
    await runBatch(uppy, [tricky, 'b.png', 'c.png']);

    expect(
      onUploadSuccess.mock.calls[0][0].map((row: any) => row.name)
    ).toEqual(['b.png', 'c.png']);
    expect(
      onFileUploadSuccess.mock.calls.map(([row]) => row.name)
    ).toEqual(['b.png', 'c.png']);
    expect(h.toast).toHaveBeenCalledWith(
      `Saved 2 of 3 files. Could not save: ${tricky}`,
      'warning'
    );
  });

  it('confirms a fully successful batch without a warning', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });

  it('keeps saved rows and unlocks when another save request rejects', async () => {
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        if (name === 'a.png') return Promise.reject(new Error('network down'));
        return Promise.resolve(
          response({ ok: true, status: 200, body: savedMedia(name) })
        );
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-b.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: a.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });
});

describe('useUppyUploader Transloadit partial save batches (KAN-2082)', () => {
  const savedNoticeCalls = () =>
    h.fetch.mock.calls.filter(
      ([url]: [string]) => url === '/notifications/media-saved'
    );

  const installSaveHandler = (
    handler: (body: { name: string }) => Promise<any>
  ) => {
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        return handler(JSON.parse(String(init?.body)));
      }
      if (url === '/notifications/media-saved') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ success: true }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
  };

  it('delivers persisted siblings, releases the lock, warns, and records a durable saved notice', async () => {
    installSaveHandler(({ name }) => {
      if (name === 'b.png') return Promise.reject(new TypeError('Failed to fetch'));
      return Promise.resolve(
        response({ ok: true, status: 200, body: savedMedia(name) })
      );
    });
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    expect(h.locked).toBe(true);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-a.png' })
    );
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(h.locked).toBe(false);

    await vi.waitFor(() => expect(savedNoticeCalls()).toHaveLength(1));
    const [, init] = savedNoticeCalls()[0];
    expect(JSON.parse(init.body)).toEqual({ files: ['a.png'], total: 1 });
    expect(init.keepalive).toBe(true);
  });

  it('releases the lock and reports failures when every save rejects', async () => {
    installSaveHandler(() => Promise.reject(new TypeError('Failed to fetch')));
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    expect(h.locked).toBe(true);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not save: a.png, b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
    expect(savedNoticeCalls()).toHaveLength(0);
  });

  it('treats a non-JSON body as a failed save instead of a row', async () => {
    installSaveHandler(({ name }) => {
      if (name === 'b.png') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        });
      }
      return Promise.resolve(
        response({ ok: true, status: 200, body: savedMedia(name) })
      );
    });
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

  it('still delivers the full batch in original order when every save persists', async () => {
    installSaveHandler(({ name }) =>
      Promise.resolve(response({ ok: true, status: 200, body: savedMedia(name) }))
    );
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['b.png', 'a.png']);
    await runBatch(uppy, ['b.png', 'a.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.locked).toBe(false);
    expect(savedNoticeCalls()).toHaveLength(0);
  });

  it('still delivers saved rows when the durable notice request fails', async () => {
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        if (name === 'b.png') return Promise.reject(new TypeError('Failed to fetch'));
        return Promise.resolve(
          response({ ok: true, status: 200, body: savedMedia(name) })
        );
      }
      if (url === '/notifications/media-saved') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    await vi.waitFor(() => expect(savedNoticeCalls()).toHaveLength(1));
    expect(h.locked).toBe(false);
  });
});
