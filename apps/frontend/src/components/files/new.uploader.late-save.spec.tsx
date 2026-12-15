import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    counter = 0;

    constructor() {
      h.instances.push(this);
    }

    on(event: string, handler: (...args: any[]) => any) {
      const list = this.handlers.get(event) || [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }

    emit(event: string, ...args: any[]) {
      return Promise.all(
        (this.handlers.get(event) || []).map((handler) => handler(...args))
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

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      this.files[id] = { ...file, id };
      return id;
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    clear() {
      this.files = {};
    }

    cancelAll() {}
  }

  return { default: FakeUppy, BasePlugin: class {} };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {
    prepareUpload() {}
  },
}));
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: h.transloadit,
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback?: string, params?: Record<string, unknown>) =>
      String(fallback ?? _key).replace(/{{(\w+)}}/g, (match, name) =>
        params && name in params ? String(params[name]) : match
      ),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      setLocked: (locked: boolean) => {
        h.locked = locked;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
});

const completeBatch = (names: string[]) => ({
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

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart: vi.fn(),
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return {
    uppy: h.instances[0],
    onUploadSuccess,
    onFileUploadSuccess,
    onEnd,
    unmount: view.unmount,
  };
};

const addFiles = (uppy: any, names: string[]) => {
  act(() => {
    for (const name of names) {
      uppy.addFile({ name, size: 10, type: 'image/png', id: `file-${name}` });
    }
  });
};

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const refusalResponse = (status: number, body: unknown) => ({
  ok: false,
  status,
  json: async () => body,
});

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.locked = false;
  h.toast.mockReset();
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve(okResponse({}));
    }
    return Promise.resolve(okResponse({}));
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit saves that finish after unmount', () => {
  it('shows a sticky Files notice with the saved rows when the host unmounts mid-save', async () => {
    const pending = new Map<string, (value: any) => void>();
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return Promise.resolve(okResponse({}));
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        return new Promise((resolve) => pending.set(name, resolve));
      }
      return Promise.resolve(okResponse({}));
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess, unmount } =
      renderUploader();
    await act(async () => {});
    addFiles(uppy, ['a.png', 'b.png']);

    let completion: Promise<unknown> = Promise.resolve();
    act(() => {
      completion = uppy.emit('complete', completeBatch(['a.png', 'b.png']));
    });
    expect([...pending.keys()].sort()).toEqual(['a.png', 'b.png']);

    // The backend saves the rows even though the composer/picker is gone.
    unmount();
    await act(async () => {
      pending.get('a.png')!(okResponse(savedMedia('a.png')));
      pending.get('b.png')!(okResponse(savedMedia('b.png')));
      await completion;
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith(
      'The upload finished after you left the page. Saved to Files: a.png, b.png',
      'success',
      '/files?highlight=media-a.png',
      'Open in Files',
      true
    );
    expect(h.locked).toBe(false);
  });

  it('names refused rows in the sticky notice when a late save is partial', async () => {
    const pending = new Map<string, (value: any) => void>();
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return Promise.resolve(okResponse({}));
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        return new Promise((resolve) => pending.set(name, resolve));
      }
      return Promise.resolve(okResponse({}));
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess, unmount } =
      renderUploader();
    await act(async () => {});
    addFiles(uppy, ['a.png', 'b.png']);

    let completion: Promise<unknown> = Promise.resolve();
    act(() => {
      completion = uppy.emit('complete', completeBatch(['a.png', 'b.png']));
    });
    unmount();
    await act(async () => {
      pending.get('a.png')!(okResponse(savedMedia('a.png')));
      pending
        .get('b.png')!(refusalResponse(402, { message: 'Payment required' }));
      await completion;
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith(
      'The upload finished after you left the page. Saved to Files: a.png Saved 1 of 2 files. Could not save: b.png',
      'warning',
      '/files?highlight=media-a.png',
      'Open in Files',
      true
    );
  });

  it('does not save or notify when completion arrives after the host is already gone', async () => {
    const { uppy, onUploadSuccess, unmount } = renderUploader();
    await act(async () => {});
    addFiles(uppy, ['late.png']);

    unmount();
    await act(async () => {
      await uppy.emit('complete', completeBatch(['late.png']));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(
      (h.fetch as any).mock.calls.filter(
        ([url]: [string]) => url === '/files/save-media'
      )
    ).toHaveLength(0);
    expect(h.toast).not.toHaveBeenCalled();
  });
});
