import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  saveRequests: [] as Array<{ resolve: (value: any) => void }>,
  locks: [] as boolean[],
  thumbnailsPending: false,
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    onceHandlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    counter = 0;

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    log() {}
    info() {}
    setState() {}
    clear() {
      this.files = {};
    }

    on(event: string, handler: (...args: any[]) => any) {
      const list = this.handlers.get(event) || [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }

    once(event: string, handler: (...args: any[]) => any) {
      const list = this.onceHandlers.get(event) || [];
      list.push(handler);
      this.onceHandlers.set(event, list);
      return this;
    }

    emit(event: string, ...args: any[]) {
      if (event === 'thumbnail:all-generated') h.thumbnailsPending = false;
      const handlers = this.handlers.get(event) || [];
      const onceHandlers = this.onceHandlers.get(event) || [];
      this.onceHandlers.delete(event);
      return Promise.all([
        ...handlers.map((handler) => handler(...args)),
        ...onceHandlers.map((handler) => handler(...args)),
      ]);
    }

    iteratePlugins(callback: (plugin: any) => void) {
      callback({
        id: 'ThumbnailGenerator',
        queueProcessing: h.thumbnailsPending,
      });
    }

    getFiles() {
      return Object.values(this.files);
    }

    getFile(id: string) {
      return this.files[id];
    }

    getState() {
      return { files: this.files, info: [] };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id, progress: { percentage: 0 } };
      this.files[id] = stored;
      this.emit('file-added', stored);
      return id;
    }

    setFileState(id: string, state: any) {
      this.files[id] = { ...this.files[id], ...state };
    }

    removeFile(id: string) {
      const file = this.files[id];
      if (!file) return;
      delete this.files[id];
      this.emit('file-removed', file);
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
    transloadit: h.transloadit,
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));
vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    // Mirror i18next's default HTML escaping so a missing
    // `interpolation.escapeValue: false` on user text is observable here.
    useT: () => (
      _key: string,
      fallback?: string,
      params?: Record<string, any>
    ) => {
      const escapeValue = params?.interpolation?.escapeValue !== false;
      return String(fallback || _key).replace(
        /{{(\w+)}}/g,
        (match, name) => {
          if (!params || !(name in params)) return match;
          const value = String(params[name]);
          return escapeValue
            ? value
                .replaceAll('&', '&amp;')
                .replaceAll('<', '&lt;')
                .replaceAll('>', '&gt;')
                .replaceAll('"', '&quot;')
                .replaceAll("'", '&#39;')
                .replaceAll('/', '&#x2F;')
            : value;
        }
      );
    },
  })
);
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      setLocked: (locked: boolean) => {
        h.locks.push(locked);
      },
    }),
}));
vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: () => undefined,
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

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
});

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const saveMediaWithFailures = (failedNames: string[]) =>
  vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') {
      return Promise.resolve(okResponse(limits));
    }
    if (url === '/files/save-media') {
      const { name } = JSON.parse(String(init?.body));
      if (failedNames.includes(name)) {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return Promise.resolve(okResponse(savedMedia(name)));
    }
    return Promise.resolve(okResponse({}));
  });

const transloaditComplete = (
  entries: Array<{ id: string; name: string; order?: number }>
) => ({
  successful: entries.map(({ id, order }, index) => ({
    id,
    meta: { addedOrder: String(order ?? index) },
    response: { body: {} },
  })),
  failed: [],
  transloadit: [
    {
      results: {
        ':original': entries.map(({ name, order }, index) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: { addedOrder: String(order ?? index) },
        })),
      },
    },
  ],
});

const localComplete = (entries: Array<{ id: string; name: string }>) => ({
  successful: entries.map(({ id, name }) => ({
    id,
    meta: { addedOrder: '0' },
    response: { body: savedMedia(name) },
  })),
  failed: [],
});

const failedComplete = (id: string) => ({
  successful: [],
  failed: [{ id, meta: { addedOrder: '0' }, error: 'rejected' }],
});

const lastLock = () => h.locks[h.locks.length - 1];

const renderUploader = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
      ...props,
    })
  );
  return {
    uppy: h.instances[0],
    rerender: view.rerender,
    onUploadSuccess,
    onFileUploadSuccess,
    onEnd,
  };
};

const addFile = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile(file(name));
  });
  return id;
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.fetch = null;
  h.saveRequests = [];
  h.locks = [];
  h.thumbnailsPending = false;
  h.toast.mockClear();
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve(okResponse(limits));
    }
    if (url === '/files/save-media') {
      return new Promise((resolve) => {
        h.saveRequests.push({ resolve });
      });
    }
    return Promise.resolve(okResponse({}));
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader queued batch locking', () => {
  it('keeps the composer locked while a second Transloadit batch is queued during a save', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    let firstCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      firstCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: firstId, name: 'a.png' }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(1);
    expect(lastLock()).toBe(true);

    const secondId = addFile(uppy, 'b.png');
    expect(lastLock()).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('a.png')));
      await firstCompletion;
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(lastLock()).toBe(true);

    let secondCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      secondCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: secondId, name: 'b.png', order: 1 }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(2);
    expect(lastLock()).toBe(true);

    await act(async () => {
      h.saveRequests[1].resolve(okResponse(savedMedia('b.png')));
      await secondCompletion;
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(lastLock()).toBe(false);
  });

  it('keeps the composer locked while a second local batch is queued', async () => {
    h.transloadit = [];
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit(
        'complete',
        localComplete([{ id: firstId, name: 'a.png' }])
      );
    });

    expect(uppy.getState().files[firstId]).toBeUndefined();
    expect(uppy.getState().files[secondId]).toBeDefined();
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit(
        'complete',
        localComplete([{ id: secondId, name: 'b.png' }])
      );
    });

    expect(uppy.getState().files[secondId]).toBeUndefined();
    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(lastLock()).toBe(false);
  });

  it('keeps the lock until every overlapping save has settled', async () => {
    const { uppy } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    let firstCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      firstCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: firstId, name: 'a.png' }])
      );
      await Promise.resolve();
    });

    const secondId = addFile(uppy, 'b.png');
    let secondCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      secondCompletion = uppy.emit(
        'complete',
        transloaditComplete([{ id: secondId, name: 'b.png', order: 1 }])
      );
      await Promise.resolve();
    });
    expect(h.saveRequests).toHaveLength(2);

    await act(async () => {
      h.saveRequests[1].resolve(okResponse(savedMedia('b.png')));
      await secondCompletion;
    });
    expect(lastLock()).toBe(true);

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('a.png')));
      await firstCompletion;
    });
    expect(lastLock()).toBe(false);
  });

  it('leaves a failed file visible for retry and releases the lock for its settled batch', async () => {
    h.transloadit = [];
    const { uppy, onFileUploadSuccess } = renderUploader({
      preserveFilesOnError: true,
    });
    await act(async () => {});

    const id = addFile(uppy, 'rejected.png');
    await act(async () => {
      await uppy.emit('complete', failedComplete(id));
    });

    expect(uppy.getState().files[id]).toBeDefined();
    expect(lastLock()).toBe(false);

    const stored = uppy.getState().files[id];
    await act(async () => {
      await uppy.emit('upload-retry', stored);
    });
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit('upload-success', stored, {
        body: savedMedia('rejected.png'),
      });
    });

    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-rejected.png' }),
      expect.objectContaining({ id })
    );
    expect(uppy.getState().files[id]).toBeUndefined();
    expect(lastLock()).toBe(false);
  });

  it('releases the lock when a preserved file fails its retry', async () => {
    h.transloadit = [];
    const { uppy } = renderUploader({ preserveFilesOnError: true });
    await act(async () => {});

    const id = addFile(uppy, 'retry.png');
    await act(async () => {
      await uppy.emit('complete', failedComplete(id));
    });
    expect(lastLock()).toBe(false);

    const stored = uppy.getState().files[id];
    await act(async () => {
      await uppy.emit('upload-retry', stored);
    });
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit('upload-error', stored, new Error('rejected'), undefined);
    });

    expect(uppy.getState().files[id]).toBeDefined();
    expect(lastLock()).toBe(false);
  });

  it('releases the lock after a successful file is removed following thumbnail cleanup', async () => {
    h.transloadit = [];
    const { uppy } = renderUploader({ preserveFilesOnError: true });
    await act(async () => {});

    const id = addFile(uppy, 'first.png');
    h.thumbnailsPending = true;

    await act(async () => {
      await uppy.emit(
        'complete',
        localComplete([{ id, name: 'first.png' }])
      );
    });

    expect(uppy.getState().files[id]).toBeDefined();
    expect(lastLock()).toBe(true);

    await act(async () => {
      await uppy.emit('thumbnail:all-generated');
    });

    expect(uppy.getState().files[id]).toBeUndefined();
    expect(lastLock()).toBe(false);
  });

  it('delivers the rows that saved and warns when a save-media request rejects', async () => {
    h.fetch = saveMediaWithFailures(['b.png']);
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          { id: firstId, name: 'a.png' },
          { id: secondId, name: 'b.png', order: 1 },
        ])
      );
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(lastLock()).toBe(false);
  });

  it('still warns about the failed files when the host success callback throws', async () => {
    h.fetch = saveMediaWithFailures(['b.png']);
    const onUploadSuccess = vi.fn(() => {
      throw new Error('host callback failed');
    });
    const { uppy } = renderUploader({ onUploadSuccess });
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');
    let completionError: unknown;
    await act(async () => {
      try {
        await uppy.emit(
          'complete',
          transloaditComplete([
            { id: firstId, name: 'a.png' },
            { id: secondId, name: 'b.png', order: 1 },
          ])
        );
      } catch (error) {
        completionError = error;
      }
    });

    expect(completionError).toBeInstanceOf(Error);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(lastLock()).toBe(false);
  });

  it('keeps the save-failure warning visible after per-file success toasts', async () => {
    h.fetch = saveMediaWithFailures(['b.png']);
    const { uppy } = renderUploader({
      onFileUploadSuccess: (savedFile: any) => {
        h.toast(`Uploaded ${savedFile.originalName}.`, 'success');
      },
    });
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, 'b.png');
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          { id: firstId, name: 'a.png' },
          { id: secondId, name: 'b.png', order: 1 },
        ])
      );
    });

    expect(h.toast).toHaveBeenCalledWith('Uploaded a.png.', 'success');
    // The toaster only paints the latest message, so the warning has to be
    // the last toast: otherwise the per-file success text hides the failure.
    expect(h.toast.mock.calls.at(-1)).toEqual([
      'Saved 1 of 2 files. Could not save: b.png',
      'warning',
    ]);
  });

  it('shows failed file names literally instead of HTML-escaped', async () => {
    h.fetch = saveMediaWithFailures(["John's & co.png"]);
    const { uppy } = renderUploader();
    await act(async () => {});

    const firstId = addFile(uppy, 'a.png');
    const secondId = addFile(uppy, "John's & co.png");
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          { id: firstId, name: 'a.png' },
          { id: secondId, name: "John's & co.png", order: 1 },
        ])
      );
    });

    expect(h.toast).toHaveBeenCalledWith(
      "Saved 1 of 2 files. Could not save: John's & co.png",
      'warning'
    );
  });
});
