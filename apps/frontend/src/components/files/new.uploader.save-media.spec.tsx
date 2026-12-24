import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from '@postmill-ai/helpers/utils/custom.fetch.func';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
  lockedCalls: [] as boolean[],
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
      return { files: this.files, info: [] as never[], currentUploads: {} };
    }

    setState() {}

    getPlugin(): undefined {
      return undefined;
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id };
      this.files[id] = stored;
      // The real Uppy emits file-added; the uploader marks the batch as
      // awaiting onEnd and acquires its lock from that handler.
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
      acquireLock: (owner: string) => {
        if (!h.lockOwners.includes(owner)) {
          h.lockOwners.push(owner);
          h.locked = true;
          h.lockedCalls.push(true);
        }
      },
      releaseLock: (owner: string) => {
        h.lockOwners = h.lockOwners.filter((id) => id !== owner);
        h.locked = h.lockOwners.length > 0;
        h.lockedCalls.push(h.locked);
      },
    }),
}));

import {
  SAVE_MEDIA_LOOKUP_TIMEOUT_MS,
  useUppyUploader,
} from './new.uploader';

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

const renderUploader = (instanceIndex = 0) => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  const { unmount } = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return {
    uppy: h.instances[instanceIndex],
    onUploadSuccess,
    onFileUploadSuccess,
    onEnd,
    unmount,
  };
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

const uploadLimits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 50 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const limitsResponse = () =>
  Promise.resolve({ ok: true, json: async () => uploadLimits });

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
  h.lockedCalls = [];
  h.lockOwners = [];
  h.toast.mockReset();
  useSaveMedia(async ({ name }) =>
    response({ ok: true, status: 200, body: savedMedia(name) })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useUppyUploader save-media refusals (KAN-1843 / KAN-1896)', () => {
  it.each([
    [400, 'bad request'],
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

  it('names every file when a 429 throttles the whole batch', async () => {
    h.fetch = vi.fn((url: string) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        return Promise.resolve(
          refusal(429, { statusCode: 429, message: 'Too many requests' })
        );
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not save: a.png, b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('still warns about refused files when the host success callback throws', async () => {
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        if (name === 'b.png') {
          return Promise.resolve(
            refusal(404, { statusCode: 404, message: 'Not found' })
          );
        }
        return Promise.resolve(
          response({ ok: true, status: 200, body: savedMedia(name) })
        );
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const onUploadSuccess = vi.fn(() => {
      throw new Error('host callback failed');
    });
    renderHook(() =>
      useUppyUploader({
        onUploadSuccess,
        onStart: vi.fn(),
        onEnd: vi.fn(),
        allowedFileTypes: 'image/*',
      })
    );
    await act(async () => {});
    const uppy = h.instances[0];

    addFiles(uppy, ['a.png', 'b.png']);
    await expect(runBatch(uppy, ['a.png', 'b.png'])).rejects.toBeInstanceOf(
      Error
    );

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenLastCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
  });

  it('unlocks and names every file when every save-media request rejects', async () => {
    h.fetch = vi.fn((url: string) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess, onEnd } =
      renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not save: a.png, b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Persisted saves with unreadable responses / dropped connections
// ---------------------------------------------------------------------------
const attemptKeyFromUrl = (url: string) =>
  decodeURIComponent(
    url.slice('/files/save-attempt/'.length).split(/[?#]/)[0]
  );

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const refusedResponse = (status: number, body: unknown) => ({
  ok: false,
  status,
  json: async () => body,
});

const unreadableResponse = () => ({
  ok: true,
  status: 200,
  json: async () => {
    throw new SyntaxError('Unexpected end of JSON input');
  },
});

// The row the server persisted for a Transloadit artifact: save-media stores
// the artifact URL as the File.path.
const persistedMedia = (name: string) => ({
  ...savedMedia(name),
  path: `https://cdn.test/${name}`,
});

const lookupCalls = () =>
  (h.fetch as any).mock.calls.filter(([url]: [string]) =>
    String(url).startsWith('/files/save-attempt/'),
  );

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init?.body)));

// Every save returns a 2xx whose body cannot be parsed; the reconciliation
// lookup by durable attempt identity decides whether the row is surfaced or
// reported as unconfirmed.
const saveWithLookup = (lookup: (saveAttemptKey: string) => unknown) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') return okResponse(uploadLimits);
    if (url.startsWith('/files/save-attempt/')) {
      return lookup(attemptKeyFromUrl(url));
    }
    return unreadableResponse();
  });

const completeTransloadit = async (names: string[]) => {
  const rendered = renderUploader();
  await act(async () => {});
  addFiles(rendered.uppy, names);
  await runBatch(rendered.uppy, names);
  return rendered;
};

describe('useUppyUploader persisted saves with unreadable responses', () => {
  it('surfaces the persisted row when a 2xx body cannot be read', async () => {
    h.fetch = saveWithLookup(() =>
      okResponse({ file: persistedMedia('a.png') }),
    );

    const { onUploadSuccess, onFileUploadSuccess, onEnd } =
      await completeTransloadit(['a.png']);

    const bodies = saveMediaBodies();
    expect(bodies).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
      },
    ]);
    expect(bodies[0].saveAttemptKey.length).toBeGreaterThan(0);
    expect(lookupCalls()).toHaveLength(1);
    expect(attemptKeyFromUrl(String(lookupCalls()[0][0]))).toBe(
      bodies[0].saveAttemptKey,
    );
    // The server committed the row, so the host receives it instead of a
    // failure notice that invites a duplicate retry.
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'media-a.png',
        path: 'https://cdn.test/a.png',
      }),
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });

  it('surfaces a cross-provider copied row when the 2xx body is unreadable', async () => {
    const committed = {
      ...persistedMedia('a.png'),
      path: 'https://byo.example.com/copies/a.png',
    };
    h.fetch = saveWithLookup(() => okResponse({ file: committed }));

    const { onUploadSuccess, onFileUploadSuccess } =
      await completeTransloadit(['a.png']);

    // The save was requested at the export URL, but the committed row lives
    // at the destination provider's copied path.
    expect(saveMediaBodies()[0].path).toBe('https://cdn.test/a.png');
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'media-a.png',
        path: 'https://byo.example.com/copies/a.png',
      }),
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'media-a.png',
        path: 'https://byo.example.com/copies/a.png',
      }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });

  it('surfaces a cross-provider copied row after a dropped connection', async () => {
    const committed = {
      ...persistedMedia('a.png'),
      path: 'https://byo.example.com/copies/a.png',
    };
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(uploadLimits);
      if (url.startsWith('/files/save-attempt/')) {
        return okResponse({ file: committed });
      }
      throw new TypeError('Failed to fetch');
    });

    const { onUploadSuccess, onFileUploadSuccess } =
      await completeTransloadit(['a.png']);

    expect(saveMediaBodies()[0].path).toBe('https://cdn.test/a.png');
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'media-a.png',
        path: 'https://byo.example.com/copies/a.png',
      }),
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'media-a.png',
        path: 'https://byo.example.com/copies/a.png',
      }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });

  it('tells the user the file may already be in the library when it cannot be found', async () => {
    h.fetch = saveWithLookup(() => okResponse({ file: null }));

    const { onUploadSuccess, onFileUploadSuccess, onEnd } =
      await completeTransloadit(['a.png']);

    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    // The raw parse error must not leak into the warning.
    expect(h.toast).not.toHaveBeenCalledWith(
      'Unexpected end of JSON input',
      'warning',
    );
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files',
    );
    expect(onEnd).toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });

  it('does not confirm an unrelated same-named row when the attempt lookup is empty', async () => {
    h.fetch = saveWithLookup(() => okResponse({ file: null }));

    const { onUploadSuccess } = await completeTransloadit(['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files',
    );
  });

  it('reports an unconfirmed save when the library lookup is refused', async () => {
    h.fetch = saveWithLookup(() =>
      refusedResponse(503, { message: 'Service unavailable' }),
    );

    const { onUploadSuccess } = await completeTransloadit(['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files',
    );
    expect(h.locked).toBe(false);
  });

  it('reports an unconfirmed save when the library lookup throws', async () => {
    h.fetch = saveWithLookup(() => {
      throw new TypeError('Failed to fetch');
    });

    const { onUploadSuccess } = await completeTransloadit(['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files',
    );
  });

  it('surfaces a persisted row after a dropped connection', async () => {
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(uploadLimits);
      if (url.startsWith('/files/save-attempt/')) {
        return okResponse({ file: persistedMedia('a.png') });
      }
      throw new TypeError('Failed to fetch');
    });

    const { onUploadSuccess } = await completeTransloadit(['a.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('keeps every saved row in order when one body is unreadable', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(uploadLimits);
      if (url.startsWith('/files/save-attempt/')) {
        return okResponse({ file: persistedMedia('b.png') });
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.name === 'b.png') return unreadableResponse();
      return okResponse(savedMedia(body.name));
    });

    const { onUploadSuccess, onFileUploadSuccess } =
      await completeTransloadit(['a.png', 'b.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
      expect.objectContaining({ name: 'b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('names every unconfirmed file in a multi-file batch', async () => {
    h.fetch = saveWithLookup(() => okResponse({ file: null }));

    const { onUploadSuccess } = await completeTransloadit(['a.png', 'b.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not confirm: a.png, b.png. Check your Files library before uploading them again — they may already be there.',
      'warning',
      '/files',
      'Files',
    );
  });

  it('unlocks and reports unconfirmed when the library lookup never settles', async () => {
    vi.useFakeTimers();
    try {
      h.fetch = vi.fn(async (url: string) => {
        if (url === '/files/limits') return okResponse(uploadLimits);
        if (url.startsWith('/files/save-attempt/')) {
          // A stalled lookup: neither resolves nor rejects.
          return new Promise(() => {});
        }
        return unreadableResponse();
      });
      const { uppy, onUploadSuccess, onFileUploadSuccess, onEnd } =
        renderUploader();
      await act(async () => {});

      addFiles(uppy, ['a.png']);
      let completion: Promise<unknown> | undefined;
      act(() => {
        completion = uppy.emit('complete', completeBatch(['a.png']));
      });

      // The save rejected and the probe is hanging: nothing has been reported
      // yet, and the uploader is still locked.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(h.lockedCalls).not.toContain(false);
      expect(h.toast).not.toHaveBeenCalled();

      // The bounded probe times out; the completion handler still finishes and
      // reports the file as unconfirmed instead of leaving it locked forever.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SAVE_MEDIA_LOOKUP_TIMEOUT_MS);
        await completion;
      });

      expect(h.locked).toBe(false);
      expect(onEnd).toHaveBeenCalled();
      expect(onFileUploadSuccess).not.toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(h.toast).toHaveBeenCalledWith(
        'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
        'warning',
        '/files',
        'Files',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useUppyUploader mixed refused and unreadable save batches', () => {
  // The unconfirmed file is `a.png` (2xx with an unreadable body and no
  // persisted row); the refused file is `b.png` (402 with a server message).
  const savesMixed = () =>
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(uploadLimits);
      if (url.startsWith('/files/save-attempt/')) {
        return okResponse({ file: null });
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.name === 'a.png') return unreadableResponse();
      return refusedResponse(402, { message: 'Storage quota exceeded' });
    });

  it.each([
    ['unreadable first', ['a.png', 'b.png']],
    ['refused first', ['b.png', 'a.png']],
  ])(
    'surfaces the refusal and keeps the refused file out of the unconfirmed list (%s)',
    async (_label, names) => {
      h.fetch = savesMixed();

      const { onUploadSuccess, onFileUploadSuccess } =
        await completeTransloadit(names);

      expect(onFileUploadSuccess).not.toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(lookupCalls()).toHaveLength(1);
      expect(h.toast).toHaveBeenCalledTimes(1);
      const [message, variant, url, label] = h.toast.mock.calls[0];
      // One notice carries both outcomes: the definite refusal keeps its
      // message and only the unreadable file is named as unconfirmed.
      expect(message).toBe(
        'Saved 0 of 2 files. Storage quota exceeded. Could not confirm: a.png. Check your Files library before uploading them again — they may already be there.',
      );
      expect(variant).toBe('warning');
      expect(url).toBe('/files');
      expect(label).toBe('Files');
      expect(h.locked).toBe(false);
    },
  );

  it('keeps a saved row when the same batch has a refusal and an unreadable save', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(uploadLimits);
      if (url.startsWith('/files/save-attempt/')) {
        return okResponse({ file: null });
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.name === 'b.png') return unreadableResponse();
      if (body.name === 'c.png') {
        return refusedResponse(402, { message: 'Storage quota exceeded' });
      }
      return okResponse(savedMedia(body.name));
    });

    const { onUploadSuccess, onFileUploadSuccess } =
      await completeTransloadit(['a.png', 'b.png', 'c.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'a.png' }),
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledTimes(1);
    const [message] = h.toast.mock.calls[0];
    expect(message).toContain('Saved 1 of 3 files');
    expect(message).toContain('Storage quota exceeded');
    expect(message).toContain('Could not confirm: b.png');
    expect(message).not.toContain('Could not confirm: c.png');
  });
});

describe('useUppyUploader settled save-media batches (KAN-1871)', () => {
  it('settles a partially refused 3-file batch and unlocks the composer', async () => {
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        if (name === 'b.png') {
          return Promise.resolve(
            refusal(402, { message: 'Payment required' })
          );
        }
        return Promise.resolve(
          response({ ok: true, status: 200, body: savedMedia(name) })
        );
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png', 'c.png']);
    await runBatch(uppy, ['a.png', 'b.png', 'c.png']);

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-c.png' }),
    ]);
    expect(
      onFileUploadSuccess.mock.calls.map(([row]) => row.id)
    ).toEqual(['media-a.png', 'media-c.png']);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not save: b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('reports every file when the whole batch is refused and unlocks', async () => {
    h.fetch = vi.fn((url: string) => {
      if (url === '/files/limits') return limitsResponse();
      if (url === '/files/save-media') {
        return Promise.resolve(refusal(402, { message: 'Payment required' }));
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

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

  it('settles the batch when one save-media call rejects outright', async () => {
    useSaveMedia(({ name }) => {
      if (name === 'b.png') return Promise.reject(new Error('network down'));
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

  it('unlocks and warns when the completion payload is malformed', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png']);
    await act(async () => {
      await expect(
        uppy.emit('complete', {
          successful: [
            {
              id: 'file-a.png',
              meta: { addedOrder: '0' },
              response: { body: {} },
            },
          ],
          failed: [],
          transloadit: [{ results: { ':original': [{ name: 'a.png' }] } }],
        })
      ).rejects.toBeInstanceOf(Error);
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'The upload finished, but the files could not be added. Check the Files page before trying again.',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('does not clear a newer uploader lock when a disposed uploader settles', async () => {
    let resolveSave!: (value: any) => void;
    useSaveMedia(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        })
    );

    const first = renderUploader();
    await act(async () => {});
    addFiles(first.uppy, ['a.png']);

    let completion!: Promise<unknown>;
    act(() => {
      completion = first.uppy.emit('complete', completeBatch(['a.png']));
    });
    expect(resolveSave).toBeTypeOf('function');

    first.unmount();

    const second = renderUploader(1);
    await act(async () => {});
    addFiles(second.uppy, ['b.png']);
    h.locked = true;

    resolveSave(
      response({ ok: true, status: 200, body: savedMedia('a.png') })
    );
    await act(async () => {
      await completion;
    });

    expect(h.locked).toBe(true);
    expect(first.onUploadSuccess).not.toHaveBeenCalled();
    expect(first.onFileUploadSuccess).not.toHaveBeenCalled();
    expect(second.onUploadSuccess).not.toHaveBeenCalled();
  });

  it('unlocks and warns when a host callback throws', async () => {
    renderHook(() =>
      useUppyUploader({
        onUploadSuccess: () => {
          throw new Error('host callback failed');
        },
        onStart: vi.fn(),
        onEnd: vi.fn(),
        allowedFileTypes: 'image/*',
      })
    );
    const uppy = h.instances[0];
    await act(async () => {});

    addFiles(uppy, ['a.png']);
    await expect(runBatch(uppy, ['a.png'])).rejects.toBeInstanceOf(Error);

    // With every row saved, the uploader keeps the result recoverable via a
    // sticky Files notice while the completion still rejects.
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

describe('useUppyUploader save-media failures (KAN-2041)', () => {
  it('releases the composer lock and warns when a save-media POST rejects', async () => {
    useSaveMedia(() => Promise.reject(new TypeError('Failed to fetch')));

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png']);
    h.locked = true;
    await runBatch(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('releases the composer lock when save-media returns a non-JSON body', async () => {
    useSaveMedia(() =>
      Promise.resolve({
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      })
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png']);
    h.locked = true;
    await runBatch(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files'
    );
    expect(h.locked).toBe(false);
  });

  it('releases the composer lock when one save in a batch fails', async () => {
    useSaveMedia(({ name }) =>
      name === 'b.png'
        ? Promise.reject(new Error('network down'))
        : Promise.resolve(
            response({ ok: true, status: 200, body: savedMedia(name) })
          )
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    h.locked = true;
    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-a.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });
});

describe('useUppyUploader settled 402 batches (KAN-1720)', () => {
  it('settles a multi-file batch when Move to billing is chosen on a 402', async () => {
    const billingPrompt = vi.fn((_message: string) => false);
    const realFetch = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest: async (_url, _options, current) => {
        if (current.status !== 402) return true;
        const { message } = await current.clone().json();
        return billingPrompt(message);
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: any, init?: any) => {
        const url = String(input);
        if (url.endsWith('/files/limits')) {
          return new Response(JSON.stringify(uploadLimits), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/files/save-media')) {
          const { name } = JSON.parse(String(init?.body));
          if (name === 'a.png') {
            return new Response(
              JSON.stringify({ message: 'Hosted storage limit reached.' }),
              {
                status: 402,
                headers: { 'Content-Type': 'application/json' },
              }
            );
          }
          return new Response(JSON.stringify(savedMedia(name)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );
    h.fetch = vi.fn((url: string, init?: any) => realFetch(url, init));

    const { uppy, onUploadSuccess, onFileUploadSuccess, onEnd } =
      renderUploader();
    await act(async () => {});

    addFiles(uppy, ['a.png', 'b.png']);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await act(async () => {
        await Promise.race([
          uppy.emit('complete', completeBatch(['a.png', 'b.png'])),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('save batch never settled')),
              500
            );
          }),
        ]);
      });
    } finally {
      if (timer) clearTimeout(timer);
    }

    expect(billingPrompt).toHaveBeenCalledWith(
      'Hosted storage limit reached.'
    );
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
    expect(onEnd).toHaveBeenCalled();
  });
});
