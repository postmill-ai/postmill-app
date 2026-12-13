import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

// A minimal stand-in for Uppy: the hook only registers handlers and builds an
// instance, so recording them is enough to drive `complete` by hand.
const hoisted = vi.hoisted(() => {
  class FakeUppy {
    static instance: FakeUppy;
    handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};

    constructor() {
      FakeUppy.instance = this;
    }

    addPreProcessor() {}
    use() {}
    setFileMeta() {}
    setOptions() {}
    removeFile() {}
    log() {}
    info() {}
    clear() {}
    getFiles() {
      return [];
    }
    getState() {
      return { files: {} };
    }
    on(event: string, callback: (...args: unknown[]) => unknown) {
      (this.handlers[event] ||= []).push(callback);
    }
    async emit(event: string, payload?: unknown) {
      for (const callback of this.handlers[event] || []) {
        await callback(payload);
      }
    }
  }

  const limits = {
    maxBytes: 1024,
    image: { maxBytes: 1024 },
    video: { maxBytes: 1024 },
    audio: { maxBytes: 1024 },
    document: { maxBytes: 1024 },
  };

  return { FakeUppy, limits };
});

vi.mock('@uppy/core', () => ({ default: hoisted.FakeUppy }));
vi.mock('@uppy/compressor', () => ({ default: class Compressor {} }));
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class Plugin {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: ['auth-key', 'template-id'],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: { setLocked: () => void }) => unknown) =>
    selector({ setLocked: vi.fn() }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

import { useUppyUploader } from './new.uploader';

const renderUploader = (folderId: string | null = null) =>
  renderHook(() =>
    useUppyUploader({
      folderId,
      allowedFileTypes: 'image/*',
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
    })
  );

/** One completed Transloadit assembly holding a single result. */
const completeAssembly = (userMeta: Record<string, unknown>) => ({
  successful: [],
  transloadit: [
    {
      results: {
        ':original': [
          {
            url: 'https://cdn.example.com/uploads/asset.jpg',
            name: 'asset.jpg',
            user_meta: userMeta,
          },
        ],
      },
    },
  ],
});

const saveMediaBodies = () =>
  mockFetch.mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve({ ok: true, status: 200, json: async () => hoisted.limits });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 'file-1' }) });
  });
});

describe('useUppyUploader — Transloadit results keep their folder', () => {
  it('sends the folder the file was added from on the save-media body', async () => {
    renderUploader('folder-7');

    await hoisted.FakeUppy.instance.emit(
      'complete',
      completeAssembly({ addedOrder: 0, folderId: 'folder-7' })
    );

    expect(saveMediaBodies()).toEqual([
      {
        name: 'asset.jpg',
        originalName: 'asset.jpg',
        path: 'https://cdn.example.com/uploads/asset.jpg',
        folderId: 'folder-7',
      },
    ]);
  });

  it('falls back to the folder the uploader is showing when the result carries no folder meta', async () => {
    renderUploader('folder-7');

    await hoisted.FakeUppy.instance.emit('complete', completeAssembly({ addedOrder: 0 }));

    expect(saveMediaBodies()[0]).toMatchObject({ folderId: 'folder-7' });
  });

  it('treats an empty meta folder as a root upload rather than the folder shown later', async () => {
    // The file was added at the library root; the user then opened a folder
    // while the assembly was running. The empty meta is the add-time answer,
    // so the save must not follow the newer folder.
    renderUploader('folder-7');

    await hoisted.FakeUppy.instance.emit(
      'complete',
      completeAssembly({ addedOrder: 0, folderId: '' })
    );

    expect(saveMediaBodies()).toEqual([
      {
        name: 'asset.jpg',
        originalName: 'asset.jpg',
        path: 'https://cdn.example.com/uploads/asset.jpg',
      },
    ]);
  });

  it('leaves folderId off the body for a root upload', async () => {
    renderUploader(null);

    await hoisted.FakeUppy.instance.emit(
      'complete',
      completeAssembly({ addedOrder: 0, folderId: '' })
    );

    expect(saveMediaBodies()[0]).not.toHaveProperty('folderId');
  });

  it('re-fetches the open folder once the result is saved there', async () => {
    const onUploadSuccess = vi.fn();
    renderHook(() =>
      useUppyUploader({
        folderId: 'folder-7',
        allowedFileTypes: 'image/*',
        onUploadSuccess,
        onStart: vi.fn(),
        onEnd: vi.fn(),
      })
    );

    await hoisted.FakeUppy.instance.emit(
      'complete',
      completeAssembly({ addedOrder: 0, folderId: 'folder-7' })
    );

    // The host's onUploadSuccess is what refreshes the folder-scoped list, so
    // the saved row is delivered to the caller with the save already complete.
    expect(onUploadSuccess).toHaveBeenCalledWith([{ id: 'file-1' }]);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));
  });
});
