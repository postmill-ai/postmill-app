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

    // The release uploader removes successful files by iterating its plugins
    // and waiting for thumbnails when one is still generating. This fake
    // registers no plugins, so removal is immediate and this is a no-op.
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
      return { files: this.files, info: [] };
    }

    clear() {}

    cancelAll() {}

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

vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: () => undefined,
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 50 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const savedMedia = (id: string, name: string, folderId: string | null) => ({
  id,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
  folderId,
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
  failed: [],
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
  const { rerender } = renderHook(
    ({ folder }: { folder?: string | null }) =>
      useUppyUploader({
        onUploadSuccess,
        onStart,
        onEnd,
        allowedFileTypes: 'image/*',
        folderId: folder,
      }),
    { initialProps: { folder: folderId } }
  );
  return {
    onUploadSuccess,
    onStart,
    onEnd,
    rerender: (folder?: string | null) => rerender({ folder }),
  };
};

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.fetch = vi.fn(async (url: string) => {
    if (url === '/files/limits') {
      return { json: async () => limits };
    }
    const body = JSON.parse(
      String((h.fetch as any).mock.calls.at(-1)?.[1]?.body ?? '{}')
    );
    return {
      ok: true,
      json: async () =>
        savedMedia('media-1', 'a.png', body.folderId ?? null),
    };
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit save-media folder', () => {
  it("files the saved rows in the folder the uploader was pointed at", async () => {
    const { onUploadSuccess } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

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
        folderId: 'folder-1',
      },
    ]);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-1', folderId: 'folder-1' }),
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
        folderId: 'folder-1',
      },
    ]);
  });

  it('keeps the folder chosen when the file was added even if the uploader moved', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', { id: 'file-1', name: 'a.png' });
    });
    await act(async () => {
      rerender('folder-2');
    });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete('file-1', 'a.png'));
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

  it('keeps a root-added result at the library root after the uploader moves into a folder', async () => {
    const { rerender } = renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', { id: 'file-1', name: 'a.png' });
    });
    await act(async () => {
      rerender('folder-2');
    });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete('file-1', 'a.png'));
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
      },
    ]);
  });
});
