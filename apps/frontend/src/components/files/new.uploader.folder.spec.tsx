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

    cancelAll = vi.fn();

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

type ResultMeta = { order?: number; folderId?: unknown };

const transloaditResult = (
  name: string,
  { order = 0, folderId }: ResultMeta = {}
) => ({
  url: `https://cdn.test/${name}`,
  name,
  user_meta: {
    addedOrder: String(order),
    ...(folderId === undefined ? {} : { folderId }),
  },
});

// Transloadit returns a map of result buckets. `complete` reads the first one,
// so the shape mirrors a real assembly result.
const transloaditComplete = (results: ReturnType<typeof transloaditResult>[]) => ({
  successful: results.map((result, order) => ({
    id: `file-${result.name}`,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [],
  transloadit: [{ results: { ':original': results } }],
});

const renderUploader = (folderId?: string | null) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const view = renderHook(
    ({ currentFolderId }: { currentFolderId?: string | null }) =>
      useUppyUploader({
        onUploadSuccess,
        onStart,
        onEnd,
        allowedFileTypes: 'image/*',
        folderId: currentFolderId,
      }),
    { initialProps: { currentFolderId: folderId } }
  );
  return { ...view, onUploadSuccess, onStart, onEnd };
};

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

beforeEach(() => {
  h.instances = [];
  // Non-empty disables the local XHR uploader; completions then go through the
  // Transloadit save path this spec exercises.
  h.transloadit = ['transloadit-key'];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.fetch = vi.fn(async (url: string) => {
    if (url === '/files/limits') {
      return { json: async () => limits };
    }
    return { json: async () => savedMedia('media-1', 'a.png') };
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit save-media folder', () => {
  it('files a saved result in the folder it was added from', async () => {
    renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([transloaditResult('a.png', { folderId: 'folder-1' })])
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

  it('keeps the add-time folder when the uploader moves before completion', async () => {
    const { rerender } = renderUploader('folder-a');
    await act(async () => {});
    const uppy = h.instances[0];

    rerender({ currentFolderId: 'folder-b' });
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([transloaditResult('a.png', { folderId: 'folder-a' })])
      );
    });

    expect(saveMediaBodies()).toEqual([
      expect.objectContaining({ folderId: 'folder-a' }),
    ]);
  });

  it('keeps a root-added result at the library root after moving into a folder', async () => {
    const { rerender } = renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

    rerender({ currentFolderId: 'folder-b' });
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([transloaditResult('a.png', { folderId: '' })])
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

  it('uses the add-time folder when a result omits folder metadata after moving', async () => {
    const { rerender } = renderUploader('folder-a');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', { id: 'file-a' });
    });
    rerender({ currentFolderId: 'folder-b' });
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([transloaditResult('a.png', { order: 0 })])
      );
    });

    expect(saveMediaBodies()).toEqual([
      expect.objectContaining({ folderId: 'folder-a' }),
    ]);
  });

  it('keeps a metadata-less result at the root when it was added there', async () => {
    const { rerender } = renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', { id: 'file-a' });
    });
    rerender({ currentFolderId: 'folder-b' });
    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([transloaditResult('a.png', { order: 0 })])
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

  it("falls back to the uploader's folder when no add-time folder was recorded", async () => {
    renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('complete', transloaditComplete([transloaditResult('a.png')]));
    });

    expect(saveMediaBodies()).toEqual([
      expect.objectContaining({ folderId: 'folder-1' }),
    ]);
  });

  it('falls back when the result carries a non-string folder id', async () => {
    renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          transloaditResult('a.png', { folderId: 42 as unknown }),
        ])
      );
    });

    expect(saveMediaBodies()).toEqual([
      expect.objectContaining({ folderId: 'folder-1' }),
    ]);
  });

  it('files each result of a mixed batch in its own folder', async () => {
    renderUploader('folder-current');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          transloaditResult('a.png', { order: 0, folderId: 'folder-a' }),
          transloaditResult('b.png', { order: 1 }),
          transloaditResult('c.png', { order: 2, folderId: '' }),
        ])
      );
    });

    expect(saveMediaBodies()).toEqual([
      expect.objectContaining({ name: 'a.png', folderId: 'folder-a' }),
      expect.objectContaining({ name: 'b.png', folderId: 'folder-current' }),
      expect.objectContaining({ name: 'c.png' }),
    ]);
    expect(saveMediaBodies()[2]).not.toHaveProperty('folderId');
  });
});
