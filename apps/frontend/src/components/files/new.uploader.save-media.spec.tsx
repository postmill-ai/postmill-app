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
      this.files[id] = { ...file, id };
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

const limitsResponse = () =>
  Promise.resolve({ ok: true, json: async () => ({}) });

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
      await uppy.emit('complete', {
        successful: [
          {
            id: 'file-a.png',
            meta: { addedOrder: '0' },
            response: { body: {} },
          },
        ],
        failed: [],
        transloadit: [{ results: { ':original': [{ name: 'a.png' }] } }],
      });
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
    await runBatch(uppy, ['a.png']);

    expect(h.toast).toHaveBeenCalledWith(
      'The upload finished, but the files could not be added. Check the Files page before trying again.',
      'warning'
    );
    expect(h.locked).toBe(false);
  });
});
