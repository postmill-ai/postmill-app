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

    removeFile(id: string) {
      delete this.files[id];
    }

    setFileMeta() {}

    setFileState() {}

    setOptions() {}

    cancelAll() {}

    log() {}

    setState() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    clear() {}

    iteratePlugins() {}

    once() {}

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
  useT: () => (
    _key: string,
    fallback: string,
    params?: Record<string, unknown>
  ) =>
    params
      ? fallback.replace(/{{(\w+)}}/g, (match, name) =>
          name in params ? String(params[name]) : match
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

const jsonResponse = (body: Record<string, unknown>) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const nonJsonResponse = () => ({
  ok: true,
  status: 200,
  json: async () => {
    throw new SyntaxError('Unexpected token < in JSON at position 0');
  },
});

const transloaditBatch = (
  files: { id: string; name: string; order: number }[]
) => ({
  successful: files.map(({ id, order }) => ({
    id,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [],
  transloadit: [
    {
      results: {
        ':original': files.map(({ name, order }) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: { addedOrder: String(order) },
        })),
      },
    },
  ],
});

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
});

const saveByName = (
  handler: (name: string) => Promise<any> | any
) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return { json: async () => limits };
    }
    const { name } = JSON.parse(String(init?.body));
    return handler(name);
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

const completeBatch = async (
  files: { id: string; name: string; order: number }[]
) => {
  const { onUploadSuccess, onFileUploadSuccess, onEnd } = renderUploader();
  await act(async () => {});
  const uppy = h.instances[0];
  await act(async () => {
    await uppy.emit('complete', transloaditBatch(files));
  });
  return { onUploadSuccess, onFileUploadSuccess, onEnd };
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.fetch = saveByName((name) => jsonResponse(savedMedia(name)));
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit save-media settlement', () => {
  it('confirms every row when all save-media calls resolve', async () => {
    const { onUploadSuccess, onFileUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: 'media-a.png' })
    );
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 'media-b.png' })
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('keeps the rows that saved when another save rejects', async () => {
    h.fetch = saveByName((name) => {
      if (name === 'b.png') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return jsonResponse(savedMedia(name));
    });

    const { onUploadSuccess, onFileUploadSuccess, onEnd } =
      await completeBatch([
        { id: 'file-1', name: 'a.png', order: 0 },
        { id: 'file-2', name: 'b.png', order: 1 },
        { id: 'file-3', name: 'c.png', order: 2 },
      ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-c.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: 'media-a.png' })
    );
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 'media-c.png' })
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(onEnd).toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not save: b.png',
      'warning'
    );
  });

  it('keeps the rows that saved when a 2xx body is not JSON', async () => {
    h.fetch = saveByName((name) =>
      name === 'b.png' ? nonJsonResponse() : jsonResponse(savedMedia(name))
    );

    const { onUploadSuccess, onFileUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
      { id: 'file-3', name: 'c.png', order: 2 },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-c.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: 'media-a.png' })
    );
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 'media-c.png' })
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 2 of 3 files. Could not save: b.png',
      'warning'
    );
  });

  it('reports a single failed save without confirming an empty batch', async () => {
    h.fetch = saveByName(() => Promise.reject(new TypeError('Failed to fetch')));

    const { onUploadSuccess, onFileUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
  });

  it('releases the lock and reports every file when no row saved', async () => {
    h.fetch = saveByName(() => Promise.reject(new TypeError('Failed to fetch')));

    const { onUploadSuccess, onFileUploadSuccess } = await completeBatch([
      { id: 'file-1', name: 'a.png', order: 0 },
      { id: 'file-2', name: 'b.png', order: 1 },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not save: a.png, b.png',
      'warning'
    );
  });

  it('delivers saved rows in original add order when results arrive out of order', async () => {
    const { onUploadSuccess, onFileUploadSuccess } = await completeBatch([
      { id: 'file-2', name: 'b.png', order: 1 },
      { id: 'file-1', name: 'a.png', order: 0 },
    ]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: 'media-a.png' })
    );
    expect(onFileUploadSuccess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 'media-b.png' })
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
    expect(h.toast).not.toHaveBeenCalled();
  });
});
