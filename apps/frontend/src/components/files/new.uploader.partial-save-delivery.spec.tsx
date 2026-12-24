import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Transloadit path persists each assembly artifact through its own
// `POST /files/save-media` after Uppy has already reported `complete`. A
// failure for one artifact must not discard the rows that sibling calls
// already created. These tests drive that handler directly with a fake Uppy
// instance so each save outcome is deterministic.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as any,
  locked: false,
  lockOwners: new Set<string>(),
  toasts: [] as any[][],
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
    iteratePlugins() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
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
      const stored = { ...file, id };
      this.files[id] = stored;
      this.emit('file-added', stored);
      return id;
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    clear() {
      this.files = {};
    }

    cancelAll() {
      this.files = {};
    }
  }

  return { default: FakeUppy, BasePlugin: class {} };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {
    prepareUpload() {}
  },
}));
vi.mock('@uppy/react', () => ({ Dashboard: (): null => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: ['transloadit-key', 'template-id'],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({
    show: (...args: any[]) => {
      h.toasts.push(args);
    },
  }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce(
          (text, [key, value]) => text.replace(`{{${key}}}`, String(value)),
          fallback
        )
      : fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: (owner: string) => {
        h.lockOwners.add(owner);
        h.locked = true;
      },
      releaseLock: (owner: string) => {
        h.lockOwners.delete(owner);
        h.locked = h.lockOwners.size > 0;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 10 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
};

const file = (name: string) => ({ name, size: 10, type: 'image/png' });

const completeResult = (names: string[]) => ({
  successful: names.map((name, order) => ({
    id: `file-${name}`,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [] as never[],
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

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  type: 'image',
});

const rendered = (
  overrides: {
    onUploadSuccess?: (result: any) => void;
    onFileUploadSuccess?: (savedFile: any) => void;
  } = {}
) => {
  const onUploadSuccess = vi.fn(overrides.onUploadSuccess);
  const onFileUploadSuccess = vi.fn(overrides.onFileUploadSuccess);
  const onEnd = vi.fn();
  const onStart = vi.fn();
  const hook = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
      folderId: null,
    })
  );
  return {
    ...hook,
    uppy: h.instances[0],
    onUploadSuccess,
    onFileUploadSuccess,
    onEnd,
    onStart,
  };
};

const queue = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile({ ...file(name), id: `file-${name}` });
  });
  return id;
};

const limitsResponse = () => Promise.resolve({ json: async () => limits });

const complete = async (uppy: any, names: string[]) => {
  await act(async () => {
    try {
      await uppy.emit('complete', completeResult(names));
    } catch {
      // The unpatched handler lets one rejection abort the whole batch; the
      // assertions below describe the outcome the user should get instead.
    }
  });
};

const savedResponse = (name: string) =>
  Promise.resolve({ ok: true, json: async () => savedMedia(name) });

beforeEach(() => {
  h.instances = [];
  h.locked = false;
  h.lockOwners = new Set();
  h.toasts = [];
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/limits') {
      return limitsResponse();
    }
    return savedResponse('unexpected.png');
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useUppyUploader persisted siblings in a partial save batch', () => {
  it('delivers the persisted siblings and names the file that failed', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      const { name } = JSON.parse(init?.body ?? '{}');
      if (name === 'b.png') return Promise.reject(new Error('network down'));
      return savedResponse(name);
    });

    queue(uppy, 'a.png');
    queue(uppy, 'b.png');

    await complete(uppy, ['a.png', 'b.png']);

    // The row persisted before the sibling rejected must reach the composer,
    // not vanish into the media library.
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-a.png' })
    );
    expect(h.toasts).toEqual([
      ['Saved 1 of 2 files. Could not save: b.png', 'warning'],
    ]);
    expect(h.locked).toBe(false);
  });

  it('does not deliver a refused save as media and still releases the lock', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      const { name } = JSON.parse(init?.body ?? '{}');
      if (name === 'b.png') {
        return Promise.resolve({
          ok: false,
          status: 402,
          json: async () => ({ message: 'Storage limit reached' }),
        });
      }
      return savedResponse(name);
    });

    queue(uppy, 'a.png');
    queue(uppy, 'b.png');

    await complete(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.toasts).toEqual([
      ['Saved 1 of 2 files. Could not save: b.png', 'warning'],
    ]);
    expect(h.locked).toBe(false);
  });

  it('reports every failed file when no save in the batch persists', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string) => {
      if (url === '/files/limits') return limitsResponse();
      return Promise.reject(new Error('network down'));
    });

    queue(uppy, 'a.png');
    queue(uppy, 'b.png');

    await complete(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      ['Saved 0 of 2 files. Could not save: a.png, b.png', 'warning'],
    ]);
    expect(h.locked).toBe(false);
  });

  it('names the file when a single save is refused', async () => {
    const { uppy, onUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string) => {
      if (url === '/files/limits') return limitsResponse();
      return Promise.reject(new Error('network down'));
    });

    queue(uppy, 'a.png');

    await complete(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      ['Could not save the uploaded media "a.png".', 'warning'],
    ]);
    expect(h.locked).toBe(false);
  });

  it('still delivers the full batch in original order when every save persists', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = rendered();
    await act(async () => {});
    h.fetch.mockImplementation((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      const { name } = JSON.parse(init?.body ?? '{}');
      return savedResponse(name);
    });

    queue(uppy, 'b.png');
    queue(uppy, 'a.png');

    await complete(uppy, ['b.png', 'a.png']);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(h.toasts).toHaveLength(0);
    expect(h.locked).toBe(false);
  });

  it('shows the partial-save warning after the host per-file success toasts', async () => {
    const delivered: string[] = [];
    const { uppy } = rendered({
      onFileUploadSuccess: (savedFile: any) => {
        delivered.push(savedFile.name);
        // The media picker toasts a success for every delivered row. The
        // shared toaster keeps a single text slot, so a warning emitted before
        // these toasts would be overwritten and the failed file never named.
        h.toasts.push([`Uploaded ${savedFile.name}.`, 'success']);
      },
    });
    await act(async () => {});
    h.fetch.mockImplementation((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      const { name } = JSON.parse(init?.body ?? '{}');
      if (name === 'b.png') return Promise.reject(new Error('network down'));
      return savedResponse(name);
    });

    queue(uppy, 'a.png');
    queue(uppy, 'b.png');

    await complete(uppy, ['a.png', 'b.png']);

    expect(delivered).toEqual(['a.png']);
    expect(h.toasts[h.toasts.length - 1]).toEqual([
      'Saved 1 of 2 files. Could not save: b.png',
      'warning',
    ]);
    expect(h.locked).toBe(false);
  });

  it('still warns when a host callback throws', async () => {
    const { uppy } = rendered({
      onFileUploadSuccess: () => {
        throw new Error('host callback failed');
      },
    });
    await act(async () => {});
    h.fetch.mockImplementation((url: string, init?: any) => {
      if (url === '/files/limits') return limitsResponse();
      const { name } = JSON.parse(init?.body ?? '{}');
      if (name === 'b.png') return Promise.reject(new Error('network down'));
      return savedResponse(name);
    });

    queue(uppy, 'a.png');
    queue(uppy, 'b.png');

    await complete(uppy, ['a.png', 'b.png']);

    expect(h.toasts).toEqual([
      [
        'The upload finished, but the files could not be added. Check the Files page before trying again.',
        'warning',
      ],
      ['Saved 1 of 2 files. Could not save: b.png', 'warning'],
    ]);
    expect(h.locked).toBe(false);
  });
});
