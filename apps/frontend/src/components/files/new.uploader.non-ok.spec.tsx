import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as null | ((url: string, init?: RequestInit) => Promise<any>),
  setLocked: vi.fn(),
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
        (this.handlers.get(event) || []).map((callback) => callback(...args)),
      );
    }

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
    iteratePlugins() {}
    once() {}
    log() {}
    info() {}
    clear() {}

    removeFile(id: string) {
      delete this.files[id];
    }

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    cancelAll() {}
  }

  return { default: FakeUppy, Uppy: FakeUppy, BasePlugin: class {} };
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
    selector({ setLocked: h.setLocked }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () => (_key: string, fallback?: string, params?: Record<string, any>) => {
      const escapeValue = params?.interpolation?.escapeValue !== false;
      return String(fallback || _key).replace(/{{(\w+)}}/g, (match, name) => {
        if (!params || !(name in params)) return match;
        const value = String(params[name]);
        return escapeValue ? value.replaceAll('&', '&amp;') : value;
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
  thumbnail: null,
  type: 'image',
  folderId: null,
});

const transloaditComplete = (names: string[]) => ({
  successful: names.map((name, order) => ({
    id: `file-${name}`,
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

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const refusedResponse = (status: number, body: unknown) => ({
  ok: false,
  status,
  json: vi.fn(async () => body),
});

const renderUploader = (
  onUploadSuccess = vi.fn(),
  onFileUploadSuccess = vi.fn(),
) => {
  const onStart = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    }),
  );
  return { onUploadSuccess, onFileUploadSuccess, onStart, onEnd };
};

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

const runBatch = async (
  names: string[],
  onUploadSuccess = vi.fn(),
  onFileUploadSuccess?: () => void,
) => {
  const callbacks = renderUploader(onUploadSuccess, onFileUploadSuccess);
  await act(async () => {});
  const uppy = h.instances[0];

  await act(async () => {
    await uppy.emit('complete', transloaditComplete(names));
  });

  return { uppy, ...callbacks };
};

beforeEach(() => {
  h.instances = [];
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

describe('useUppyUploader save-media refusals', () => {
  it.each([403, 404, 429, 500])(
    'treats a %i save-media response as unconfirmed',
    async (status) => {
      const refused = refusedResponse(status, {
        statusCode: status,
        message: 'The file was not saved',
      });
      h.fetch = vi.fn(async (url: string) => {
        if (url === '/files/limits') return okResponse(limits);
        return refused;
      });

      const { onUploadSuccess, onEnd } = await runBatch(['a.png']);

      // The JSON error envelope must never be parsed as a saved row.
      expect(refused.json).not.toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(h.toast).toHaveBeenCalledWith(
        'Could not confirm the uploaded media "a.png".',
        'warning',
      );
      expect(onEnd).toHaveBeenCalled();
      expect(h.setLocked).toHaveBeenLastCalledWith(false);
    },
  );

  it('names the refused file in the warning for a single-file batch', async () => {
    const refused = refusedResponse(403, {
      statusCode: 403,
      message: 'Forbidden',
    });
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      return refused;
    });

    await runBatch(['invoice.png']);

    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm the uploaded media "invoice.png".',
      'warning',
    );
  });

  it('delivers the rows that saved and warns about the unconfirmed ones', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const { name } = JSON.parse(String(init?.body ?? '{}'));
      if (name === 'b.png') {
        return refusedResponse(403, { statusCode: 403, message: 'Forbidden' });
      }
      return okResponse(savedMedia(name));
    });

    const { onUploadSuccess } = await runBatch(['a.png', 'b.png', 'c.png']);

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
      },
      {
        name: 'b.png',
        originalName: 'b.png',
        path: 'https://cdn.test/b.png',
      },
      {
        name: 'c.png',
        originalName: 'c.png',
        path: 'https://cdn.test/c.png',
      },
    ]);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-c.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not confirm: b.png',
      'warning',
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('delivers only confirmed rows to the per-file host callback', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const { name } = JSON.parse(String(init?.body ?? '{}'));
      if (name === 'b.png') {
        return refusedResponse(403, { statusCode: 403, message: 'Forbidden' });
      }
      return okResponse(savedMedia(name));
    });

    const { onFileUploadSuccess } = await runBatch(['a.png', 'b.png', 'c.png']);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: 'media-a.png' }),
    );
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 'media-c.png' }),
    );
  });

  it('lists every unconfirmed file when none of the batch was saved', async () => {
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      return refusedResponse(500, { statusCode: 500, message: 'Server error' });
    });

    const { onUploadSuccess } = await runBatch(['a.png', 'b.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm the uploaded media: a.png, b.png',
      'warning',
    );
  });

  it('keeps the rows in their original add order', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const { name } = JSON.parse(String(init?.body ?? '{}'));
      // Resolve in reverse order to prove the sort uses addedOrder.
      await new Promise((resolve) =>
        setTimeout(resolve, name === 'a.png' ? 10 : 0),
      );
      return okResponse(savedMedia(name));
    });

    const { onUploadSuccess } = await runBatch(['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('shows the unconfirmed file name literally instead of HTML-escaped', async () => {
    const refusedName = "a&b'<c>.png";
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      return refusedResponse(500, { statusCode: 500, message: 'Server error' });
    });

    await runBatch([refusedName]);

    expect(h.toast).toHaveBeenCalledWith(
      `Could not confirm the uploaded media "${refusedName}".`,
      'warning',
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('still warns when the host success callback throws', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const { name } = JSON.parse(String(init?.body ?? '{}'));
      if (name === 'b.png') {
        return refusedResponse(404, { statusCode: 404, message: 'Not found' });
      }
      return okResponse(savedMedia(name));
    });

    const onUploadSuccess = vi.fn(() => {
      throw new Error('host callback failed');
    });

    let completionError: unknown;
    try {
      await runBatch(['a.png', 'b.png'], onUploadSuccess);
    } catch (error) {
      completionError = error;
    }

    expect(completionError).toBeInstanceOf(Error);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not confirm: b.png',
      'warning',
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('does not warn when every save is confirmed', async () => {
    const { onUploadSuccess } = await runBatch(['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });
});
