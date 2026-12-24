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

vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: (): undefined => undefined,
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

const result = (
  name: string,
  options: { order?: number; folderId?: string; includeUserMeta?: boolean } = {}
) => {
  const userMeta: Record<string, string> = {
    addedOrder: String(options.order ?? 0),
  };
  if (options.folderId !== undefined) {
    userMeta.folderId = options.folderId;
  }
  return {
    url: `https://cdn.test/${name}`,
    name,
    ...(options.includeUserMeta === false ? {} : { user_meta: userMeta }),
  };
};

const completeEvent = (results: ReturnType<typeof result>[]) => ({
  successful: results.map((item, index) => ({
    id: `file-${index}`,
    meta: { addedOrder: String(index) },
    response: { body: {} },
  })),
  failed: [] as never[],
  transloadit: [{ results: { ':original': results } }],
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

const addedFile = (id: string, name: string) => ({
  id,
  name,
  type: 'image/png',
  size: 10,
});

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
      return { ok: true, status: 200, json: async () => limits };
    }
    return { ok: true, status: 200, json: async () => savedMedia('media-1', 'a.png') };
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit save-media folder', () => {
  it('saves each result in the folder it was added from', async () => {
    const { onUploadSuccess } = renderUploader('folder-current');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        completeEvent([
          result('a.png', { folderId: 'folder-added', order: 0 }),
        ])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-added',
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
        completeEvent([result('a.png', { folderId: '', order: 0 })])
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

  it('falls back to the uploader folder when a result omits its folder metadata', async () => {
    renderUploader('folder-current');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('complete', completeEvent([result('a.png')]));
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-current',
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
        completeEvent([result('a.png', { folderId: '', order: 0 })])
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
        completeEvent([result('a.png', { order: 0 })])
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

  it('keeps a folder-origin derived result in its add-time folder after switching folders', async () => {
    const { rerender } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('file-added', addedFile('file-0', 'a.png'));
    });
    rerender({ folderId: 'folder-2' });
    await act(async () => {
      await uppy.emit(
        'complete',
        completeEvent([result('a.png', { order: 0 })])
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

  it('keeps each result of a mixed batch in its own folder', async () => {
    renderUploader('folder-current');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        completeEvent([
          result('a.png', { folderId: 'folder-a', order: 0 }),
          result('b.png', { folderId: 'folder-b', order: 1 }),
        ])
      );
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-a',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-b',
      },
    ]);
  });
});
