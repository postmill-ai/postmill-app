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
    }

    once(event: string, callback: (...args: any[]) => any) {
      this.on(event, callback);
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    setFileMeta() {}

    setFileState() {}

    setOptions() {}

    log() {}

    info() {}

    setState() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    clear() {}

    cancelAll() {}

    emit(event: string, ...args: any[]) {
      return Promise.all(
        (this.handlers[event] || []).map((callback) => callback(...args))
      );
    }
  }

  return { default: Uppy, Uppy, BasePlugin };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {},
}));

vi.mock('@uppy/react', () => ({
  Dashboard: () => null,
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
    selector({ setLocked: h.setLocked }),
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
  thumbnail: null,
  type: 'image',
});

type TransloaditResult = {
  name: string;
  order?: number;
  /** `undefined` omits the field, `''` is what the uploader sends from the root. */
  folderId?: string;
  /** Derived results may omit `user_meta` entirely. */
  omitUserMeta?: boolean;
  /** Add order of the original Uppy file; defaults to the result order. */
  fileOrder?: number;
};

const transloaditComplete = (results: TransloaditResult[]) => ({
  successful: results.map(({ order, fileOrder }, index) => {
    const addedOrder = fileOrder ?? order ?? index;
    return {
      id: `file-${addedOrder}`,
      meta: { addedOrder: String(addedOrder) },
      response: { body: {} },
    };
  }),
  failed: [],
  transloadit: [
    {
      results: {
        ':original': results.map(({ name, order, folderId, omitUserMeta }) => ({
          url: `https://cdn.test/${encodeURIComponent(name)}`,
          name,
          ...(omitUserMeta
            ? {}
            : {
                user_meta: {
                  addedOrder: String(order ?? 0),
                  ...(folderId === undefined ? {} : { folderId }),
                },
              }),
        })),
      },
    },
  ],
});

const renderUploader = (folderId?: string | null) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const view = renderHook(
    ({ folderId }: { folderId?: string | null }) =>
      useUppyUploader({
        onUploadSuccess,
        onStart,
        onEnd,
        allowedFileTypes: 'image/*',
        folderId,
      }),
    { initialProps: { folderId } }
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
        transloaditComplete([{ name: 'a.png', order: 0, folderId: 'folder-1' }])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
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
        transloaditComplete([{ name: 'a.png', order: 0, folderId: '' }])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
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
        transloaditComplete([{ name: 'a.png', order: 0 }])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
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
        ])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        folderId: 'folder-1',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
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
        transloaditComplete([{ name: 'a.png', order: 0, folderId: 'folder-1' }])
      );
    });

    rerender({ folderId: 'folder-2' });
    (h.fetch as any).mockClear();

    await act(async () => {
      // No add-time entry for this batch (e.g. a re-uploaded/derived result);
      // it must use the folder open at completion, not the previous batch's.
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'c.png', order: 0 }])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'c.png',
        originalName: 'c.png',
        path: 'https://cdn.test/c.png',
        folderId: 'folder-2',
      },
    ]);
  });

  it('keeps a later overlapping batch add-time folder when an earlier batch completes', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    // Batch A starts in folder-1 and batch B starts in folder-2 while A is
    // still in flight; the user then navigates to folder-3.
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });
    rerender({ folderId: 'folder-2' });
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-1', 'b.png'));
    });
    rerender({ folderId: 'folder-3' });

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'a.png', order: 0, folderId: 'folder-1' }])
      );
    });
    await act(async () => {
      // B's derived result omits `user_meta.folderId`; A completing first must
      // not have dropped B's add-time folder from the shared bookkeeping.
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'b.png', order: 1 }])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        folderId: 'folder-1',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
        folderId: 'folder-2',
      },
    ]);
  });

  it('does not reuse add orders while another batch is still in flight', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });
    rerender({ folderId: 'folder-2' });
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-1', 'b.png'));
    });
    rerender({ folderId: 'folder-3' });

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'a.png', order: 0, folderId: 'folder-1' }])
      );
    });

    // Files added after A completes must not reuse orders 0/1, which are
    // settled by A or still owned by the in-flight B.
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-2', 'c.png'));
    });
    rerender({ folderId: 'folder-4' });
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-3', 'd.png'));
    });
    rerender({ folderId: 'folder-5' });

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'b.png', order: 1 }])
      );
    });
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'c.png', order: 2 }])
      );
    });
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'd.png', order: 3 }])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        folderId: 'folder-1',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
        folderId: 'folder-2',
      },
      {
        name: 'c.png',
        originalName: 'c.png',
        path: 'https://cdn.test/c.png',
        folderId: 'folder-3',
      },
      {
        name: 'd.png',
        originalName: 'd.png',
        path: 'https://cdn.test/d.png',
        folderId: 'folder-4',
      },
    ]);
  });

  it('does not file an unannotated result in another file add-time folder', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    // a.png is added in folder-1 and b.png in folder-2; the user then moves to
    // folder-3 before the batch completes.
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });
    rerender({ folderId: 'folder-2' });
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-1', 'b.png'));
    });
    rerender({ folderId: 'folder-3' });

    await act(async () => {
      // b.png's derived result omits `user_meta` entirely, so it has no add
      // order of its own. It must not inherit a.png's add-time folder; the
      // documented final fallback is the folder open at completion.
      await uppy.emit(
        'complete',
        transloaditComplete([
          { name: 'a.png', order: 0, folderId: 'folder-1' },
          { name: 'b.png', omitUserMeta: true },
        ])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        folderId: 'folder-1',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
        folderId: 'folder-3',
      },
    ]);
  });

  it('does not drop a still-in-flight batch add-time folder when an unannotated result completes', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    // Batch B is added in folder-1 (order 0) and batch A in folder-2 (order 1).
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'b.png'));
    });
    rerender({ folderId: 'folder-2' });
    await act(async () => {
      await uppy.emit('file-added', addedFile('file-1', 'a.png'));
    });
    rerender({ folderId: 'folder-3' });

    await act(async () => {
      // A completes first with a result that omits `user_meta`. Its missing
      // order must not be read as order 0 and forget B's in-flight folder.
      await uppy.emit(
        'complete',
        transloaditComplete([
          { name: 'a.png', omitUserMeta: true, fileOrder: 1 },
        ])
      );
    });
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ name: 'b.png', order: 0 }])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        folderId: 'folder-3',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
        folderId: 'folder-1',
      },
    ]);
  });
});
