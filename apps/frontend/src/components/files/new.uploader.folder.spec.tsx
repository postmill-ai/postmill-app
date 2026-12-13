import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: vi.fn(),
  setLocked: vi.fn(),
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

    setFileMeta(id: string, meta: Record<string, any>) {
      const file = (this.files[id] ||= { id, meta: {} });
      file.meta = { ...file.meta, ...meta };
    }

    setFileState(id: string, patch: Record<string, any>) {
      this.files[id] = { ...(this.files[id] || { id }), ...patch };
    }

    setOptions() {}

    cancelAll() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    clear() {}

    log() {}

    info() {}

    async emit(event: string, ...args: any[]) {
      for (const callback of this.handlers[event] || []) {
        await callback(...args);
      }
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
    transloadit: ['transloadit-key', 'template-id'],
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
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
  image: { maxBytes: 10 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const renderUploader = (folderId: string | null = null) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const hook = renderHook(
    ({ folderId: current }: { folderId: string | null }) =>
      useUppyUploader({
        folderId: current,
        onUploadSuccess,
        onStart,
        onEnd,
        allowedFileTypes: 'image/*',
      }),
    { initialProps: { folderId } }
  );
  return {
    ...hook,
    rerenderWith: (nextFolderId: string | null) =>
      hook.rerender({ folderId: nextFolderId }),
    onUploadSuccess,
    onStart,
    onEnd,
  };
};

// A Transloadit completion: Uppy reports the source files as successful and
// the assembly results carry the saved object URLs.
const transloaditComplete = (names: string[]) => ({
  successful: names.map((name, order) => ({
    id: `file-${order}`,
    name,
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

const saveMediaBodies = () =>
  h.fetch.mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

const uploadInFolder = async (folderId: string | null, names = ['photo.jpg']) => {
  const hook = renderUploader(folderId);
  const uppy = h.instances[0];

  await act(async () => {
    for (const [order, name] of names.entries()) {
      const file = { id: `file-${order}`, name };
      uppy.files[file.id] = file;
      await uppy.emit('file-added', file);
    }
    await uppy.emit('upload-start', uppy.getFiles());
    await uppy.emit('complete', transloaditComplete(names));
  });

  return hook;
};

beforeEach(() => {
  h.instances = [];
  h.setLocked.mockReset();
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return okResponse(limits);
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    return okResponse({
      id: `media-${body.name}`,
      name: body.name,
      path: `/uploads/${body.name}`,
      folderId: body.folderId ?? null,
    });
  });
});

afterEach(cleanup);

describe('Transloadit result filing', () => {
  it('saves each completed result in the folder the upload started from', async () => {
    const { onUploadSuccess } = await uploadInFolder('folder-1', ['one.jpg', 'two.jpg']);

    expect(saveMediaBodies()).toEqual([
      {
        name: 'one.jpg',
        originalName: 'one.jpg',
        path: 'https://cdn.test/one.jpg',
        folderId: 'folder-1',
      },
      {
        name: 'two.jpg',
        originalName: 'two.jpg',
        path: 'https://cdn.test/two.jpg',
        folderId: 'folder-1',
      },
    ]);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      {
        id: 'media-one.jpg',
        name: 'one.jpg',
        path: '/uploads/one.jpg',
        folderId: 'folder-1',
      },
      {
        id: 'media-two.jpg',
        name: 'two.jpg',
        path: '/uploads/two.jpg',
        folderId: 'folder-1',
      },
    ]);
  });

  it('omits folderId at the library root so the save keeps its old shape', async () => {
    await uploadInFolder(null);

    expect(saveMediaBodies()).toEqual([
      {
        name: 'photo.jpg',
        originalName: 'photo.jpg',
        path: 'https://cdn.test/photo.jpg',
      },
    ]);
  });

  it('keeps the start folder even when the user opens another folder mid-upload', async () => {
    const hook = renderUploader('folder-1');
    const uppy = h.instances[0];

    await act(async () => {
      const file = { id: 'file-0', name: 'photo.jpg' };
      uppy.files[file.id] = file;
      await uppy.emit('file-added', file);
      await uppy.emit('upload-start', [file]);
    });

    // The user opens All Files while the assembly is still running.
    hook.rerenderWith(null);

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(['photo.jpg']));
    });

    expect(saveMediaBodies()).toEqual([
      {
        name: 'photo.jpg',
        originalName: 'photo.jpg',
        path: 'https://cdn.test/photo.jpg',
        folderId: 'folder-1',
      },
    ]);
  });
});
