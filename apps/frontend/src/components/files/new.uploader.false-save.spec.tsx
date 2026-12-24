import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
  lockOwners: [] as string[],
  toast: vi.fn(),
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
    iteratePlugins() {}
    once(event: string, callback: (...args: any[]) => any) {
      return this.on(event, callback);
    }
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
    transloadit: ['transloadit-key', 'transloadit-template'],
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
      acquireLock: (owner: string) => {
        if (!h.lockOwners.includes(owner)) h.lockOwners.push(owner);
        h.setLocked(true);
      },
      releaseLock: (owner: string) => {
        h.lockOwners = h.lockOwners.filter((id) => id !== owner);
        if (h.lockOwners.length === 0) h.setLocked(false);
      },
    }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  // Mirror i18next's default interpolation escaping so the spec proves the
  // refused file names are rendered literally.
  useT:
    () =>
    (_key: string, fallback?: string, params?: Record<string, any>) => {
      const escapeValue = params?.interpolation?.escapeValue !== false;
      return String(fallback || _key).replace(/{{(\w+)}}/g, (match, name) => {
        if (!params || !(name in params)) return match;
        const value = String(params[name]);
        return escapeValue
          ? value
              .replaceAll('&', '&amp;')
              .replaceAll('<', '&lt;')
              .replaceAll('>', '&gt;')
              .replaceAll('"', '&quot;')
              .replaceAll("'", '&#39;')
              .replaceAll('/', '&#x2F;')
          : value;
      });
    },
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 50 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null as null,
  type: 'image',
  folderId: null as null,
});

const transloaditComplete = (
  items: Array<{ url: string; name?: string }>
) => ({
  successful: items.map((item, order) => ({
    id: `file-${order}`,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [] as never[],
  transloadit: [
    {
      results: {
        ':original': items.map((item, order) => ({
          url: item.url,
          name: item.name,
          user_meta: { addedOrder: String(order) },
        })),
      },
    },
  ],
});

const okResponse = (body: unknown, status = 200) => ({
  ok: true,
  status,
  json: async () => body,
});

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return { onUploadSuccess, onFileUploadSuccess, onStart, onEnd };
};

const runBatch = async (items: Array<{ url: string; name?: string }>) => {
  const { onUploadSuccess, onFileUploadSuccess, onStart, onEnd } =
    renderUploader();
  await act(async () => {});
  const uppy = h.instances[0];

  for (const [index, item] of items.entries()) {
    await act(async () => {
      await uppy.emit('file-added', {
        id: `file-${index}`,
        name: item.name || item.url.split('/').pop() || 'unnamed',
        type: 'image/png',
        size: 10,
      });
    });
  }

  await act(async () => {
    await uppy.emit('complete', transloaditComplete(items));
  });

  return { uppy, onUploadSuccess, onFileUploadSuccess, onStart, onEnd };
};

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

beforeEach(() => {
  h.instances = [];
  h.lockOwners = [];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return okResponse(limits);
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    return okResponse(savedMedia(body.name));
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader save-media false bodies', () => {
  it('drops a 2xx response whose body is false and names the file', async () => {
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      // The route answers `false` with 201 when it refuses an empty basename.
      return okResponse(false, 201);
    });

    const { onUploadSuccess, onFileUploadSuccess, onEnd } = await runBatch([
      { url: 'https://cdn.test/a.png', name: 'a.png' },
    ]);

    // The false body must never reach the host as a media row, and a batch
    // with nothing saved must not be confirmed to the host.
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
    expect(onEnd).toHaveBeenCalled();
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it.each([
    ['false', false],
    ['null', null],
    ['an empty string', ''],
  ])('treats a 2xx response with %s as a failed save', async (_label, body) => {
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      return okResponse(body, 201);
    });

    const { onUploadSuccess, onFileUploadSuccess } = await runBatch([
      { url: 'https://cdn.test/a.png', name: 'a.png' },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
  });

  it('delivers the rows that saved and warns about the false-body row', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const { name } = JSON.parse(String(init?.body ?? '{}'));
      if (name === 'b.png') return okResponse(false, 201);
      return okResponse(savedMedia(name));
    });

    const { onUploadSuccess, onFileUploadSuccess } = await runBatch([
      { url: 'https://cdn.test/a.png', name: 'a.png' },
      { url: 'https://cdn.test/b.png', name: 'b.png' },
      { url: 'https://cdn.test/c.png', name: 'c.png' },
    ]);

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
        saveAttemptKey: expect.any(String),
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
        saveAttemptKey: expect.any(String),
      },
      {
        name: 'c.png',
        originalName: 'c.png',
        path: 'https://cdn.test/c.png',
        saveAttemptKey: expect.any(String),
      },
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-c.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not save: b.png',
      'warning'
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('names a refused result by its original name when the basename is empty', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const { name } = JSON.parse(String(init?.body ?? '{}'));
      // An empty basename is exactly what the route refuses with `false`.
      expect(name).toBe('');
      return okResponse(false, 201);
    });

    await runBatch([{ url: 'https://cdn.test/', name: 'clip.mp4' }]);

    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "clip.mp4".',
      'warning'
    );
  });

  it('falls back to the result URL when both basename and original name are empty', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const { name } = JSON.parse(String(init?.body ?? '{}'));
      expect(name).toBe('');
      return okResponse(false, 201);
    });

    await runBatch([{ url: 'https://cdn.test/', name: '' }]);

    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "https://cdn.test/".',
      'warning'
    );
  });

  it('lists every refused file when none of the batch saved', async () => {
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      return okResponse(false, 201);
    });

    const { onUploadSuccess, onFileUploadSuccess } = await runBatch([
      { url: 'https://cdn.test/a.png', name: 'a.png' },
      { url: 'https://cdn.test/b.png', name: 'b.png' },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not save: a.png, b.png',
      'warning'
    );
  });

  it('delivers saved rows in order and warns about nothing', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const { name } = JSON.parse(String(init?.body ?? '{}'));
      // Resolve in reverse order to prove the sort uses addedOrder.
      await new Promise((resolve) =>
        setTimeout(resolve, name === 'a.png' ? 10 : 0)
      );
      return okResponse(savedMedia(name));
    });

    const { onUploadSuccess } = await runBatch([
      { url: 'https://cdn.test/a.png', name: 'a.png' },
      { url: 'https://cdn.test/b.png', name: 'b.png' },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('shows the refused file name literally instead of HTML-escaped', async () => {
    const refusedName = "a&b'<c>.png";
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      return okResponse(false, 201);
    });

    // An empty basename falls back to the original (user supplied) name.
    await runBatch([{ url: 'https://cdn.test/', name: refusedName }]);

    expect(h.toast).toHaveBeenCalledWith(
      `Could not save the uploaded media "${refusedName}".`,
      'warning'
    );
  });
});
