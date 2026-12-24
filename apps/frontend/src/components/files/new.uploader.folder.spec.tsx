import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  acquireLock: vi.fn(),
  releaseLock: vi.fn(),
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

    on(event: string, callback: (...args: any[]) => any) {
      (this.handlers[event] ||= []).push(callback);
    }

    once(event: string, callback: (...args: any[]) => any) {
      const wrapper = (...args: any[]) => {
        this.handlers[event] = (this.handlers[event] || []).filter(
          (handler) => handler !== wrapper
        );
        return callback(...args);
      };
      (this.handlers[event] ||= []).push(wrapper);
    }

    iteratePlugins(_callback: (plugin: any) => void) {}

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
      return { files: this.files, info: [] as never[] };
    }

    clear() {}

    cancelAll = vi.fn()

    log() {}

    info() {}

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
    selector({ acquireLock: h.acquireLock, releaseLock: h.releaseLock }),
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

const transloaditComplete = (
  id: string,
  name: string,
  options: { order?: number; folderId?: string } = {}
) => ({
  successful: [
    {
      id,
      meta: { addedOrder: String(options.order ?? 0) },
      response: { body: {} },
    },
  ],
  failed: [] as never[],
  transloadit: [
    {
      results: {
        ':original': [
          {
            url: `https://cdn.test/${name}`,
            name,
            user_meta: {
              addedOrder: String(options.order ?? 0),
              ...(options.folderId === undefined
                ? {}
                : { folderId: options.folderId }),
            },
          },
        ],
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
  return { onUploadSuccess, onStart, onEnd, rerender: view.rerender };
};

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.acquireLock.mockReset();
  h.releaseLock.mockReset();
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
  it('files the saved row in the uploader folder', async () => {
    const { onUploadSuccess } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];
    await act(async () => {
      await uppy.emit('file-added', {
        id: 'file-1',
        name: 'a.png',
        type: 'image/png',
        size: 10,
      });
    });

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete('file-1', 'a.png', { folderId: 'folder-1' })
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
      await uppy.emit(
        'complete',
        transloaditComplete('file-1', 'a.png', { folderId: '' })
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

  it('keeps an explicit root upload at the root after the uploader opens a folder', async () => {
    const { rerender } = renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

    // The empty metadata folder is the add-time answer (library root). A
    // folder opened while the assembly runs must not re-file it. Flush the
    // rerender first so the completion handler sees the new open folder.
    await act(async () => {
      rerender({ folderId: 'folder-1' });
    });

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete('file-1', 'a.png', { folderId: '' })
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

  it('falls back to the uploader folder when a result omits its metadata', async () => {
    renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('complete', transloaditComplete('file-1', 'a.png'));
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

  it('keeps the start folder when metadata is missing and the uploader moves mid-upload', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('upload-start');
    });
    rerender({ folderId: null });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete('file-1', 'a.png'));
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

  it('uses the add-time folder after the uploader moves to another folder', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    // Adding a file stamps the open folder on its metadata; Transloadit echoes
    // it back. Moving the uploader before completion must not refile the row.
    rerender({ folderId: 'folder-2' });

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete('file-1', 'a.png', { folderId: 'folder-1' })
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

  it('keeps an add-time root upload at the root after the uploader opens a folder', async () => {
    const { rerender } = renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

    // The empty metadata folder is the add-time answer (library root). A
    // folder opened while the assembly runs must not re-file it.
    rerender({ folderId: 'folder-2' });

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete('file-1', 'a.png', { folderId: '' })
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

  it('still saves a result whose user_meta is missing', async () => {
    renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('complete', {
        successful: [
          {
            id: 'file-1',
            meta: { addedOrder: '0' },
            response: { body: {} },
          },
        ],
        failed: [],
        transloadit: [
          {
            results: {
              ':original': [
                {
                  url: 'https://cdn.test/a.png',
                  name: 'a.png',
                },
              ],
            },
          },
        ],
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
  });

  it('keeps the start folder as fallback when a metadata-less result finishes after navigation', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('upload-start');
    });
    rerender({ folderId: 'folder-2' });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete('file-1', 'a.png'));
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
  it('uses the add-time folder for a metadata-less result after moving to another folder', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', {
        id: 'file-1',
        name: 'a.png',
        type: 'image/png',
        size: 1,
      });
    });
    rerender({ folderId: 'folder-2' });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete('file-1', 'a.png'));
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

  it('keeps a metadata-less root-added result at the root after moving into a folder', async () => {
    const { rerender } = renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', {
        id: 'file-1',
        name: 'a.png',
        type: 'image/png',
        size: 1,
      });
    });
    rerender({ folderId: 'folder-2' });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete('file-1', 'a.png'));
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

});
