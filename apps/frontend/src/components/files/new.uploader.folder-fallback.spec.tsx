import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
  toast: vi.fn(),
  transloadit: ['transloadit-key', 'transloadit-template'] as string[],
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};

    constructor() {
      h.instances.push(this);
    }

    on(event: string, callback: (...args: any[]) => any) {
      const callbacks = this.handlers.get(event) || [];
      callbacks.push(callback);
      this.handlers.set(event, callbacks);
      return this;
    }

    once(event: string, callback: (...args: any[]) => any) {
      return this.on(event, callback);
    }

    iteratePlugins(callback: (plugin: any) => void): undefined {
      return undefined;
    }

    emit(event: string, ...args: any[]) {
      return Promise.all(
        (this.handlers.get(event) || []).map((callback) => callback(...args))
      );
    }

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
    log() {}
    info() {}
    clear() {}
    cancelAll() {}

    removeFile(id: string) {
      delete this.files[id];
    }

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] as never[], currentUploads: {} };
    }

    setState() {}

    getPlugin(): undefined {
      return undefined;
    }
  }

  return { default: FakeUppy, Uppy: FakeUppy, BasePlugin: class {} };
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
      acquireLock: () => {
        h.setLocked(true);
      },
      releaseLock: () => {
        h.setLocked(false);
      },
    }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback?: string, params?: Record<string, any>) =>
      String(fallback || _key).replace(/{{(\w+)}}/g, (match, name) => {
        if (!params || !(name in params)) return match;
        return String(params[name]);
      }),
}));

vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: (): undefined => undefined,
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 50 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const savedMedia = (name: string, folderId: string | null) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null as null,
  type: 'image',
  folderId,
});

const transloaditComplete = (names: string[], folderId?: string | null) => ({
  successful: names.map((name, order) => ({
    id: `file-${name}`,
    meta: { addedOrder: String(order), folderId: folderId ?? '' },
    response: { body: {} },
  })),
  failed: [] as never[],
  transloadit: [
    {
      results: {
        ':original': names.map((name, order) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: {
            addedOrder: String(order),
            ...(folderId ? { folderId } : {}),
          },
        })),
      },
    },
  ],
});

const localComplete = (
  name: string,
  requestedFolderId: string | null,
  savedFolderId: string | null
) => ({
  successful: [
    {
      id: `file-${name}`,
      meta: { addedOrder: '0', folderId: requestedFolderId ?? '' },
      response: { body: savedMedia(name, savedFolderId) },
    },
  ],
  failed: [] as never[],
  transloadit: [] as never[],
});

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

/** Mock the save-media call so every result lands in `savedFolderId`. */
const mockSaveMedia = (savedFolderId: string | null) => {
  h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return okResponse(limits);
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    return okResponse(savedMedia(body.name, savedFolderId));
  });
};

const renderUploader = (folderId?: string | null) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      folderId,
      onUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return { onUploadSuccess, onStart, onEnd };
};

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

const runTransloaditBatch = async (
  names: string[],
  folderId?: string | null
) => {
  const callbacks = renderUploader(folderId);
  await act(async () => {});
  const uppy = h.instances[0];

  await act(async () => {
    await uppy.emit('complete', transloaditComplete(names, folderId));
  });

  return { uppy, ...callbacks };
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key', 'transloadit-template'];
  h.setLocked.mockReset();
  h.toast.mockReset();
  mockSaveMedia(null);
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader folder fallback notice', () => {
  it('sends the add-time folder when saving a Transloadit result', async () => {
    mockSaveMedia('folder-1');

    await runTransloaditBatch(['photo.png'], 'folder-1');

    expect(saveMediaBodies()).toEqual([
      {
        name: 'photo.png',
        originalName: 'photo.png',
        path: 'https://cdn.test/photo.png',
        saveAttemptKey: expect.any(String),
        folderId: 'folder-1',
      },
    ]);
  });

  it('warns when a folder-targeted save lands at the library root', async () => {
    const { onUploadSuccess } = await runTransloaditBatch(
      ['photo.png', 'clip.mp4'],
      'folder-1'
    );

    // The rows still exist, so the host must receive them; the notice is additive.
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess.mock.calls[0][0]).toHaveLength(2);
    expect(h.toast).toHaveBeenCalledTimes(1);
    const [text, type, href] = h.toast.mock.calls[0];
    expect(type).toBe('warning');
    expect(text).toContain('All Files');
    expect(text).toContain('photo.png');
    expect(text).toContain('clip.mp4');
    expect(href).toBe('/files');
  });

  it('does not warn when the row is filed into the requested folder', async () => {
    mockSaveMedia('folder-1');

    await runTransloaditBatch(['photo.png'], 'folder-1');

    expect(h.toast).not.toHaveBeenCalled();
  });

  it('does not warn for a root upload that stays at the root', async () => {
    await runTransloaditBatch(['photo.png'], undefined);

    expect(saveMediaBodies()[0]).not.toHaveProperty('folderId');
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('delivers rows to the host when an add-time folder save falls back to the root', async () => {
    const callbacks = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];
    const queued = {
      id: 'file-photo.png',
      name: 'photo.png',
      type: 'image/png',
      size: 10,
      meta: {},
    };
    uppy.files[queued.id] = queued;
    await act(async () => {
      await uppy.emit('file-added', queued);
    });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(['photo.png'], 'folder-1'));
    });

    // The server filed the row at the root, but the batch was added to the
    // still-open folder, so the host must receive it alongside the warning.
    expect(callbacks.onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(callbacks.onUploadSuccess.mock.calls[0][0]).toHaveLength(1);
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast.mock.calls[0][1]).toBe('warning');
  });

  it('warns when the local uploader reports a root row for a folder upload', async () => {
    h.transloadit = [];
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      throw new Error(`unexpected fetch ${url}`);
    });
    const { onUploadSuccess } = renderUploader('folder-1');
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit('complete', localComplete('photo.png', 'folder-1', null));
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-photo.png', folderId: null }),
    ]);
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast.mock.calls[0][1]).toBe('warning');
  });
});
