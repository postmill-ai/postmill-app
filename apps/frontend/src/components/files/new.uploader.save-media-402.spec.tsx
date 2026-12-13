import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: ['transloadit-key'],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
  toast: vi.fn(),
}));

class FakeUppy {
  handlers = new Map<string, ((...args: any[]) => any)[]>();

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
  log() {}
  info() {}
  clear() {}

  getFiles() {
    return [];
  }

  getState() {
    return { files: {}, info: [] };
  }

  removeFile() {}
  cancelAll() {}
}

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();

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
    log() {}
    info() {}
    clear() {}

    getFiles() {
      return [];
    }

    getState() {
      return { files: {}, info: [] };
    }

    removeFile() {}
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
  // Mirror i18next interpolation so the spec proves file names reach the user.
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
  useLaunchStore:
    (selector: (state: { setLocked: (locked: boolean) => void }) => unknown) =>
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
  successful: [],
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

const jsonResponse = (ok: boolean, status: number, body: unknown) => ({
  ok,
  status,
  json: vi.fn(async () => body),
});

const limitsResponse = () => Promise.resolve(jsonResponse(true, 200, {}));

// Route /files/limits to a benign response and let each test answer
// /files/save-media.
const useSaveMedia = (
  save: (body: { name: string; path: string }) => Promise<any>
) => {
  h.fetch = vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') return limitsResponse();
    if (url === '/files/save-media') {
      return save(JSON.parse(String(init?.body)));
    }
    return limitsResponse();
  });
};

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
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
  };
};

const runBatch = async (uppy: any, names: string[]) => {
  await act(async () => {
    await uppy.emit('complete', completeBatch(names));
  });
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key'];
  h.locked = false;
  h.toast.mockReset();
  useSaveMedia(async ({ name }) => jsonResponse(true, 200, savedMedia(name)));
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader save-media refusals (KAN-1894)', () => {
  it('settles a handled 402: warns, confirms nothing, and unlocks', async () => {
    // The payment dialog was confirmed/dismissed, so the wrapper settles with
    // the 402 response instead of hanging or handing back a saved row.
    useSaveMedia(async () =>
      jsonResponse(false, 402, { message: 'Storage limit reached' })
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('keeps the rows that saved when a sibling save is refused', async () => {
    useSaveMedia(async ({ name }) =>
      name === 'a.png'
        ? jsonResponse(false, 402, { message: 'Storage limit reached' })
        : jsonResponse(true, 200, savedMedia(name))
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-b.png' })
    );
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: a.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('treats a rejected save as failed instead of rejecting the whole batch', async () => {
    useSaveMedia(async ({ name }) =>
      name === 'a.png'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : jsonResponse(true, 200, savedMedia(name))
    );

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: a.png',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('warns with the fallback message when the refusal body is unreadable', async () => {
    useSaveMedia(async () => ({
      ok: false,
      status: 500,
      json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')),
    }));

    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "a.png".',
      'warning'
    );
    expect(h.locked).toBe(false);
  });

  it('confirms a fully successful batch in add order without a warning', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    await runBatch(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.locked).toBe(false);
  });
});
