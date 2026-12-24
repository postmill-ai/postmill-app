import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The uploader intentionally outlives the component so an in-flight batch can
// still persist its media. The listeners it registered, however, must not keep
// mutating composer state after unmount. These tests drive `complete` directly
// (including the Transloadit save-media path) while the host is unmounted.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as any,
  transloadit: [] as string[],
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

    addPreProcessor() {}
    use() {}
    iteratePlugins(): never[] {
      return [];
    }
    once() {}
    setOptions() {}
    setFileMeta() {}
    log() {}
    info() {}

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

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] as never[] };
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
      delete this.files[id];
    }

    clear() {
      this.files = {};
    }

    cancelAll() {
      this.clear();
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
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));

import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 50 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
};

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const renderUploader = () => {
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes: 'image/*',
    })
  );
  return {
    uppy: h.instances[h.instances.length - 1],
    unmount: view.unmount,
  };
};

const addFile = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile({ name, size: 10, type: 'image/png' });
  });
  return id;
};

const localComplete = (entries: Array<{ id: string; name: string }>) => ({
  successful: entries.map(({ id, name }) => ({
    id,
    meta: { addedOrder: '0' },
    response: { body: { id: `media-${name}`, path: `/uploads/${name}` } },
  })),
  failed: [] as never[],
});

const transloaditComplete = (entries: Array<{ name: string }>) => ({
  successful: entries.map(({ name }) => ({
    id: `assembly-${name}`,
    meta: { addedOrder: '0' },
    response: { body: { Location: `https://cdn.test/${name}` } },
  })),
  failed: [] as never[],
  transloadit: [
    {
      results: {
        optimized: entries.map(({ name }, index) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: { addedOrder: String(index) },
        })),
      },
    },
  ],
});

beforeEach(() => {
  useLaunchStore.getState().reset();
  h.instances = [];
  h.transloadit = [];
  h.toast.mockClear();
  h.fetch = vi.fn((url: string) =>
    url === '/files/limits'
      ? Promise.resolve(okResponse(limits))
      : Promise.resolve(okResponse({ id: 'saved', path: '/uploads/saved.png' }))
  );
});

afterEach(() => {
  cleanup();
  useLaunchStore.getState().reset();
});

describe('useUppyUploader unmount cleanup', () => {
  it('releases the composer lock when the uploader unmounts mid-batch', async () => {
    const first = renderUploader();
    await act(async () => {});

    addFile(first.uppy, 'a.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    first.unmount();

    expect(useLaunchStore.getState().locked).toBe(false);
  });

  it('leaves the lock raised when an older uploader unmounts beside a newer one', async () => {
    const first = renderUploader();
    await act(async () => {});
    addFile(first.uppy, 'a.png');

    // A second uploader (e.g. another composer surface) acquires the shared
    // lock before the first one unmounts.
    const second = renderUploader();
    await act(async () => {});
    const secondFileId = addFile(second.uppy, 'b.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    first.unmount();

    expect(useLaunchStore.getState().locked).toBe(true);

    await act(async () => {
      await second.uppy.emit(
        'complete',
        localComplete([{ id: secondFileId, name: 'b.png' }])
      );
    });

    expect(useLaunchStore.getState().locked).toBe(false);
  });

  it('lets a mounted uploader re-add and release after a newer acquisition settled', async () => {
    const first = renderUploader();
    await act(async () => {});
    const firstFileId = addFile(first.uppy, 'a.png');

    const second = renderUploader();
    await act(async () => {});
    const secondFileId = addFile(second.uppy, 'b.png');

    await act(async () => {
      await second.uppy.emit(
        'complete',
        localComplete([{ id: secondFileId, name: 'b.png' }])
      );
    });
    // The owner-scoped lock stays raised while A's first batch is still live.
    expect(useLaunchStore.getState().locked).toBe(true);

    // A's first batch is still in flight; the user pastes another file into
    // post A. The re-add keeps A as the owner, and its settlements can still
    // lower the shared flag once every file is done.
    const reAddedFileId = addFile(first.uppy, 'c.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    await act(async () => {
      await first.uppy.emit(
        'complete',
        localComplete([{ id: reAddedFileId, name: 'c.png' }])
      );
    });
    expect(useLaunchStore.getState().locked).toBe(true);

    await act(async () => {
      await first.uppy.emit(
        'complete',
        localComplete([{ id: firstFileId, name: 'a.png' }])
      );
    });

    expect(useLaunchStore.getState().locked).toBe(false);
  });

  it('does not let an unmounted uploader release a newer composer lock', async () => {
    const first = renderUploader();
    await act(async () => {});
    const firstFileId = addFile(first.uppy, 'a.png');

    first.unmount();

    // Composer B opens and starts its own batch after A has closed.
    const second = renderUploader();
    await act(async () => {});
    const secondFileId = addFile(second.uppy, 'b.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    // A's upload settles late. Its `complete` listener must not touch B's lock.
    await act(async () => {
      await first.uppy.emit(
        'complete',
        localComplete([{ id: firstFileId, name: 'a.png' }])
      );
    });

    expect(useLaunchStore.getState().locked).toBe(true);

    await act(async () => {
      await second.uppy.emit(
        'complete',
        localComplete([{ id: secondFileId, name: 'b.png' }])
      );
    });

    expect(useLaunchStore.getState().locked).toBe(false);
  });

  it('does not let an unmounted uploader error release a newer composer lock', async () => {
    const first = renderUploader();
    await act(async () => {});
    addFile(first.uppy, 'a.png');

    // A newer uploader owns the shared lock, so unmounting the older host
    // leaves it raised.
    const second = renderUploader();
    await act(async () => {});
    addFile(second.uppy, 'b.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    first.unmount();
    expect(useLaunchStore.getState().locked).toBe(true);

    // A's detached Uppy instance raises an error late. Its `error` listener
    // releases through the same inert-after-unmount path as `complete`.
    await act(async () => {
      await first.uppy.emit('error', new Error('late failure'));
    });

    expect(useLaunchStore.getState().locked).toBe(true);
  });

  it('does not let an unmounted Transloadit save release a newer composer lock', async () => {
    h.transloadit = ['transloadit-key', 'template-id'];

    let resolveSave: (value: any) => void = () => {};
    const savePending = new Promise((resolve) => {
      resolveSave = resolve;
    });
    h.fetch = vi.fn((url: string) =>
      url === '/files/limits'
        ? Promise.resolve(okResponse(limits))
        : savePending
    );

    const first = renderUploader();
    await act(async () => {});
    addFile(first.uppy, 'a.png');

    // The Transloadit batch completes and begins persisting its artifacts.
    let firstComplete: Promise<unknown> = Promise.resolve();
    await act(async () => {
      firstComplete = first.uppy.emit(
        'complete',
        transloaditComplete([{ name: 'a.png' }])
      );
      await Promise.resolve();
    });

    // The composer closes while the save is still settling.
    first.unmount();
    expect(useLaunchStore.getState().locked).toBe(false);

    // A newer composer starts its own upload.
    const second = renderUploader();
    await act(async () => {});
    addFile(second.uppy, 'b.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    // A's save now resolves; the stale listener must leave B's lock alone.
    await act(async () => {
      resolveSave(okResponse({ id: 'saved-a', path: '/uploads/a.png' }));
      await firstComplete;
    });

    expect(useLaunchStore.getState().locked).toBe(true);
  });

  it('ignores a late file-added from an unmounted uploader', async () => {
    const first = renderUploader();
    await act(async () => {});
    first.unmount();

    // The Uppy instance can still receive a file after its host is gone (for
    // example a drop or plugin that was already queued). That listener must
    // not raise the shared composer lock again.
    act(() => {
      first.uppy.addFile({ name: 'late.png', size: 10, type: 'image/png' });
    });

    expect(useLaunchStore.getState().locked).toBe(false);
  });

  it('does not let a late file-added from an unmounted uploader pin a newer lock', async () => {
    const first = renderUploader();
    await act(async () => {});
    first.unmount();

    // A newer composer owns the shared lock.
    const second = renderUploader();
    await act(async () => {});
    const secondFileId = addFile(second.uppy, 'b.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    // A's detached instance receives a file late. It must not become the
    // latest acquisition, or B's settlement below can never lower the flag.
    act(() => {
      first.uppy.addFile({ name: 'late.png', size: 10, type: 'image/png' });
    });

    await act(async () => {
      await second.uppy.emit(
        'complete',
        localComplete([{ id: secondFileId, name: 'b.png' }])
      );
    });

    expect(useLaunchStore.getState().locked).toBe(false);
  });
});
