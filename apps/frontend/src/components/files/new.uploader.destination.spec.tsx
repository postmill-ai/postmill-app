import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: vi.fn(),
  setLocked: vi.fn(),
  toast: vi.fn(),
  transloadit: ['transloadit-key', 'template-id'],
  savedFolderId: null as string | null,
}));

vi.mock('@uppy/core', () => {
  class BasePlugin {}

  class Uppy {
    files: Record<string, any> = {};
    plugins: { id: string }[] = [];
    state: Record<string, any> = {};
    handlers: Record<string, ((...args: any[]) => any)[]> = {};

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}

    use() {}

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

    iteratePlugins(callback: (plugin: { id: string }) => void) {
      this.plugins.forEach(callback);
    }

    once() {}

    setState(patch: Record<string, any>) {
      this.state = { ...this.state, ...patch };
    }

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [], ...this.state };
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    clear() {}

    cancelAll() {}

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
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce(
          (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
          fallback
        )
      : fallback,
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

// A refused save settles with a JSON error envelope instead of a saved row.
const refusedResponse = () => ({
  ok: false,
  status: 500,
  json: async () => ({
    statusCode: 500,
    message: 'Internal server error',
  }),
});

const renderUploader = (
  folderId: string | null = null,
  folderName: string | null = null
) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const hook = renderHook(
    ({
      folderId: current,
      folderName: currentName,
    }: {
      folderId: string | null;
      folderName: string | null;
    }) =>
      useUppyUploader({
        folderId: current,
        folderName: currentName,
        onUploadSuccess,
        onStart,
        onEnd,
        allowedFileTypes: 'image/*',
      }),
    { initialProps: { folderId, folderName } }
  );
  return {
    ...hook,
    rerenderWith: (
      nextFolderId: string | null,
      nextFolderName: string | null = null
    ) => hook.rerender({ folderId: nextFolderId, folderName: nextFolderName }),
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

const startUpload = async (
  hook: ReturnType<typeof renderUploader>,
  names = ['photo.jpg']
) => {
  const uppy = h.instances[0];
  await act(async () => {
    for (const [order, name] of names.entries()) {
      const file = {
        id: `file-${order}`,
        name,
        type: 'image/jpeg',
        size: 10,
      };
      uppy.files[file.id] = file;
      await uppy.emit('file-added', file);
    }
    await uppy.emit('upload-start', uppy.getFiles());
  });
  return { uppy, hook };
};

beforeEach(() => {
  h.instances = [];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.transloadit = ['transloadit-key', 'template-id'];
  h.savedFolderId = null;
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return okResponse(limits);
    }
    // The save endpoint decides where the row lands; the notice must follow the
    // response rather than the requested folder.
    const body = JSON.parse(String(init?.body ?? '{}'));
    return okResponse({
      id: `media-${body.name}`,
      name: body.name,
      path: `/files/media-${body.name}`,
      folderId: h.savedFolderId,
    });
  });
});

afterEach(cleanup);

describe('upload destination notice', () => {
  it('names the destination when the result lands outside the folder on screen', async () => {
    h.savedFolderId = 'folder-1';
    const hook = renderUploader('folder-1', 'Brand assets');
    const { uppy } = await startUpload(hook, ['one.jpg', 'two.jpg']);

    // The user opens another folder while the assembly is still running.
    hook.rerenderWith('folder-2', 'Campaign');

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(['one.jpg', 'two.jpg']));
    });

    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith('Saved to "Brand assets"', 'success');
  });

  it('stays quiet when the results land in the folder being viewed', async () => {
    h.savedFolderId = 'folder-1';
    const hook = renderUploader('folder-1', 'Brand assets');
    const { uppy } = await startUpload(hook);

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(['photo.jpg']));
    });

    expect(h.toast).not.toHaveBeenCalled();
  });

  it('names All Files when a root result completes after the user opened a folder', async () => {
    const hook = renderUploader(null);
    const { uppy } = await startUpload(hook);

    hook.rerenderWith('folder-1', 'Brand assets');

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(['photo.jpg']));
    });

    expect(h.toast).toHaveBeenCalledWith('Saved to "All Files"', 'success');
  });

  it('still points at the start folder when its name is not known', async () => {
    h.savedFolderId = 'folder-1';
    const hook = renderUploader('folder-1');
    const { uppy } = await startUpload(hook);

    hook.rerenderWith(null);

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(['photo.jpg']));
    });

    expect(h.toast).toHaveBeenCalledWith(
      'Saved to the folder the upload started in',
      'success'
    );
  });

  it('names the destination for a direct upload filed elsewhere', async () => {
    h.transloadit = [];
    const hook = renderUploader('folder-1', 'Brand assets');
    const { uppy } = await startUpload(hook);

    hook.rerenderWith('folder-2', 'Campaign');

    await act(async () => {
      await uppy.emit('complete', {
        successful: [
          {
            id: 'file-0',
            name: 'photo.jpg',
            meta: { addedOrder: '0' },
            response: { body: { id: 'media-1', folderId: 'folder-1' } },
          },
        ],
        failed: [],
      });
    });

    expect(h.toast).toHaveBeenCalledWith('Saved to "Brand assets"', 'success');
  });

  it('does not name a folder when a batch landed in several places', async () => {
    h.transloadit = [];
    const hook = renderUploader('folder-1', 'Brand assets');
    const { uppy } = await startUpload(hook);

    hook.rerenderWith('folder-2', 'Campaign');

    await act(async () => {
      await uppy.emit('complete', {
        successful: [
          {
            id: 'file-0',
            name: 'one.jpg',
            meta: { addedOrder: '0' },
            response: { body: { id: 'media-1', folderId: 'folder-1' } },
          },
          {
            id: 'file-1',
            name: 'two.jpg',
            meta: { addedOrder: '1' },
            response: { body: { id: 'media-2', folderId: 'folder-2' } },
          },
        ],
        failed: [],
      });
    });

    expect(h.toast).not.toHaveBeenCalled();
  });

  it('stays quiet when the save is refused and nothing was filed', async () => {
    const hook = renderUploader('folder-1', 'Brand assets');
    const { uppy } = await startUpload(hook);

    hook.rerenderWith('folder-2', 'Campaign');
    h.fetch.mockImplementation(async (url: string) =>
      url === '/files/limits' ? okResponse(limits) : refusedResponse()
    );

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(['photo.jpg']));
    });

    expect(h.toast.mock.calls.some(([, type]) => type === 'success')).toBe(false);
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "photo.jpg".',
      'warning'
    );
  });

  it('names only the saved rows when another save in the batch is refused', async () => {
    const hook = renderUploader('folder-1', 'Brand assets');
    const { uppy } = await startUpload(hook, ['one.jpg', 'two.jpg']);

    hook.rerenderWith('folder-2', 'Campaign');
    h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const body = JSON.parse(String(init?.body ?? '{}'));
      return body.name === 'two.jpg'
        ? refusedResponse()
        : okResponse({
            id: `media-${body.name}`,
            name: body.name,
            path: `/files/media-${body.name}`,
            folderId: 'folder-1',
          });
    });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(['one.jpg', 'two.jpg']));
    });

    expect(h.toast).toHaveBeenCalledWith('Saved to "Brand assets"', 'success');
    expect(h.toast).toHaveBeenLastCalledWith(
      'Saved 1 of 2 files. Could not save: two.jpg',
      'warning'
    );
  });
});
