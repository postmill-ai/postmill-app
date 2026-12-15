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
      return { files: this.files, info: [] };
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

vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: () => {},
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
  /** `undefined` omits the field, `''` is what a root upload sends. */
  folderId?: string;
};

const transloaditComplete = (results: TransloaditResult[]) => ({
  successful: results.map(({ order }, index) => ({
    id: `file-${order ?? index}`,
    meta: { addedOrder: String(order ?? index) },
    response: { body: {} },
  })),
  failed: [],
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
  it('files a saved result in the folder that was selected for the upload', async () => {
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

  it('keeps a root upload at the library root when another folder is open at completion', async () => {
    const { rerender } = renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });
    // The user opens a folder while the assembly is still running. The file
    // was added at the root, so the empty root marker must win over the
    // completion-time folder.
    rerender({ folderId: 'folder-2' });
    await act(async () => {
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

  it('keeps a root-origin derived result at the root when its metadata omits folderId', async () => {
    const { rerender } = renderUploader(null);
    await act(async () => {});
    const uppy = h.instances[0];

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
      },
    ]);
  });

  it('falls back to the completion-time folder when a result omits folder metadata', async () => {
    renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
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

  it('files each result in the folder that was selected when it was added', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });
    // The user moves to another folder before the batch finishes; the result
    // still carries the metadata stamped when its file was added.
    rerender({ folderId: 'folder-2' });
    await act(async () => {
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
  });
});
