import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class BasePlugin {}

  class Uppy {
    files: Record<string, any> = {};
    handlers: Record<string, ((...args: any[]) => any)[]> = {};

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}

    use() {}

    iteratePlugins() {}

    on(event: string, callback: (...args: any[]) => any) {
      (this.handlers[event] ||= []).push(callback);
      return this;
    }

    once(event: string, callback: (...args: any[]) => any) {
      return this.on(event, callback);
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    setFileMeta() {}

    setFileState() {}

    setOptions() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    clear() {}

    cancelAll() {}

    log() {}

    info() {}

    emit(event: string, ...args: any[]) {
      return Promise.all(
        (this.handlers[event] || []).map((callback) => callback(...args)),
      );
    }
  }

  return { default: Uppy, Uppy, BasePlugin };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {},
}));

vi.mock('@uppy/react', () => ({
  Dashboard: (): null => null,
}));

vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class Plugin {}, options: {} }),
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: h.transloadit,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: () => {},
      releaseLock: () => {},
    }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const savedMedia = (id: string, name: string) => ({
  id,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null as null,
  type: 'image',
});

type TransloaditResult = {
  name: string;
  order?: number;
  /** `undefined` omits the field, `''` is what the uploader sends from the root. */
  folderId?: string;
};

const transloaditComplete = (results: TransloaditResult[]) => ({
  successful: results.map(({ name, order }, index) => ({
    id: `file-${index}`,
    meta: { addedOrder: String(order ?? index) },
    response: { body: {} },
  })),
  failed: [] as never[],
  transloadit: [
    {
      results: {
        ':original': results.map(({ name, order, folderId }) => ({
          url: `https://cdn.test/${encodeURIComponent(name)}`,
          name,
          user_meta: {
            addedOrder: String(order ?? 0),
            ...(folderId === undefined ? {} : { folderId }),
          },
        })),
      },
    },
  ],
});

const renderUploader = (
  folderId?: string | null,
  options: Record<string, unknown> = {},
) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const view = renderHook(
    ({ folderId }: { folderId?: string | null }) =>
      useUppyUploader({
        ...options,
        onUploadSuccess,
        onStart,
        onEnd,
        allowedFileTypes: 'image/*',
        folderId,
      }),
    { initialProps: { folderId } },
  );
  return {
    onUploadSuccess,
    onStart,
    onEnd,
    rerender: view.rerender as (props: { folderId?: string | null }) => void,
  };
};

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

const addedFile = (id: string, name: string) => ({
  id,
  name,
  type: 'image/png',
  size: 10,
});

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key', 'template-id'];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.fetch = vi.fn(async (url: string) => {
    if (url === '/files/limits') {
      return { ok: true, json: async () => limits };
    }
    return { ok: true, json: async () => savedMedia('media-1', 'a.png') };
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit save-media folder', () => {
  it('files a saved result in the folder that was open when it was added', async () => {
    const { onUploadSuccess } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
      await uppy.emit(
        'complete',
        transloaditComplete([
          { name: 'a.png', order: 0, folderId: 'folder-1' },
        ]),
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-1',
      },
    ]);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-1' }),
    ]);
  });

  it('keeps a root upload at the library root', async () => {
    renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'a.png', order: 0, folderId: '' }]),
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
      },
    ]);
  });

  it('falls back to the add-time folder when a derived result omits folder metadata', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    // The file is added while folder-1 is open, then the user moves to
    // folder-2 before the batch finishes. A derived result that drops
    // `user_meta.folderId` must still land where the file was added.
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });
    rerender({ folderId: 'folder-2' });

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'a.png', order: 0 }]),
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-1',
      },
    ]);
  });

  it('files each result in the folder it was added from when a batch spans a folder change', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });
    rerender({ folderId: 'folder-2' });

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-1', 'b.png'));
      await uppy.emit(
        'complete',
        transloaditComplete([
          { name: 'a.png', order: 0, folderId: 'folder-1' },
          { name: 'b.png', order: 1, folderId: 'folder-2' },
        ]),
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-1',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-2',
      },
    ]);
  });

  it('does not reuse an earlier batch add-time folder', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
      await uppy.emit(
        'complete',
        transloaditComplete([
          { name: 'a.png', order: 0, folderId: 'folder-1' },
        ]),
      );
    });

    rerender({ folderId: 'folder-2' });
    (h.fetch as any).mockClear();

    await act(async () => {
      await uppy.emit('upload-start');
      // No add-time entry for this batch (e.g. a re-uploaded/derived result);
      // it must use the folder open at completion, not the previous batch's.
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'c.png', order: 0 }]),
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'c.png',
        originalName: 'c.png',
        path: 'https://cdn.test/c.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-2',
      },
    ]);
  });

  it('keeps a second batch add-time folder while the first batch save is in flight', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });

    // Hold the first batch's save open so the second batch starts while it is
    // still in flight.
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    let saveCalls = 0;
    (h.fetch as any).mockImplementation(async (url: string) => {
      if (url === '/files/limits') {
        return { ok: true, json: async () => limits };
      }
      saveCalls++;
      if (saveCalls === 1) {
        await firstSaveGate;
        return { ok: true, json: async () => savedMedia('media-1', 'a.png') };
      }
      return { ok: true, json: async () => savedMedia('media-2', 'b.png') };
    });

    let firstComplete!: Promise<unknown>;
    await act(async () => {
      firstComplete = uppy.emit(
        'complete',
        transloaditComplete([
          { name: 'a.png', order: 0, folderId: 'folder-1' },
        ]),
      );
      // Let the first save start before the second batch is added.
      await Promise.resolve();
    });

    rerender({ folderId: 'folder-2' });
    await act(async () => {
      await uppy.emit('upload-start');
      await uppy.emit('file-added', addedFile('file-1', 'b.png'));
    });

    await act(async () => {
      releaseFirstSave();
      await firstComplete;
    });

    // A derived result from the second batch omits folder metadata and the
    // uploader has moved on again; the add-time folder must still win.
    rerender({ folderId: 'folder-3' });
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'b.png', order: 1 }]),
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-1',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-2',
      },
    ]);
  });

  it('files a retained failed file in folder A after switching to folder B and retrying', async () => {
    const { onUploadSuccess, rerender } = renderUploader('folder-1', {
      preserveFilesOnError: true,
    });
    await act(async () => {});
    const uppy = h.instances[0];

    const fileA: ReturnType<typeof addedFile> & {
      error?: unknown;
      transloadit?: { assembly: string };
    } & { meta: { addedOrder: string; folderId: string } } = {
      ...addedFile('file-0', 'a.png'),
      meta: { addedOrder: '0', folderId: 'folder-1' },
    };
    uppy.files['file-0'] = fileA;
    await act(async () => {
      await uppy.emit('file-added', fileA);
      await uppy.emit('complete', {
        successful: [],
        failed: [{ ...fileA, error: new Error('assembly failed') }],
        transloadit: [{ assembly_id: 'asm-failed', results: {} }],
      });
    });
    expect(uppy.files['file-0']).toBeDefined();

    rerender({ folderId: 'folder-2' });
    const fileB = {
      ...addedFile('file-1', 'b.png'),
      meta: { addedOrder: '1', folderId: 'folder-2' },
    };
    uppy.files['file-1'] = fileB;
    await act(async () => {
      await uppy.emit('file-added', fileB);
    });

    await act(async () => {
      fileA.error = null;
      fileA.transloadit = { assembly: 'asm-retry' };
      await uppy.emit('upload-retry', fileA);
      await uppy.emit('transloadit:complete', {
        assembly_id: 'asm-retry',
        results: {
          ':original': [
            {
              url: 'https://cdn.test/a.png',
              name: 'a.png',
              // Derived output keeps the add order but drops folder metadata.
              user_meta: { addedOrder: '0' },
            },
          ],
        },
      });
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-1',
      },
    ]);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-1' }),
    ]);
  });

  it('shows the server notice when a save fell back to the storage root', async () => {
    const { onUploadSuccess } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    (h.fetch as any).mockImplementation(async (url: string) => {
      if (url === '/files/limits') {
        return { ok: true, json: async () => limits };
      }
      return {
        ok: true,
        json: async () => ({
          ...savedMedia('media-1', 'a.png'),
          notice: 'Saved at the storage root instead.',
        }),
      };
    });

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
      await uppy.emit(
        'complete',
        transloaditComplete([
          { name: 'a.png', order: 0, folderId: 'folder-1' },
        ]),
      );
    });

    expect(h.toast).toHaveBeenCalledWith(
      'Saved at the storage root instead.',
      'warning',
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-1' }),
    ]);
  });

  it('does not pass a failed save body to the success callback', async () => {
    const { onUploadSuccess } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    (h.fetch as any).mockImplementation(async (url: string) => {
      if (url === '/files/limits') {
        return { ok: true, json: async () => limits };
      }
      return {
        ok: false,
        json: async () => ({ message: 'Could not copy the file.' }),
      };
    });

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
      await uppy.emit(
        'complete',
        transloaditComplete([
          { name: 'a.png', order: 0, folderId: 'folder-1' },
        ]),
      );
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      expect.stringContaining('Could not save'),
      'warning',
    );
  });
});
