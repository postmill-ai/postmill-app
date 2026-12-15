import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

// A minimal stand-in for Uppy: the hook only registers handlers and builds an
// instance, so recording the handlers is enough to drive `complete` by hand.
const hoisted = vi.hoisted(() => {
  class FakeUppy {
    static instance: FakeUppy;
    handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
    constructor() {
      FakeUppy.instance = this;
    }
    addPreProcessor() {}
    use() {}
    on(event: string, callback: (...args: unknown[]) => unknown) {
      (this.handlers[event] ||= []).push(callback);
    }
    once(event: string, callback: (...args: unknown[]) => unknown) {
      this.on(event, callback);
    }
    iteratePlugins() {}
    setFileMeta() {}
    setFileState() {}
    getFiles() {
      return [];
    }
    getState() {
      return { files: {} };
    }
    setOptions() {}
    removeFile() {}
    log() {}
    info() {}
    clear() {}
    cancelAll() {}
    emit(event: string, payload?: unknown) {
      return Promise.all(
        (this.handlers[event] || []).map((callback) => callback(payload))
      );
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
vi.mock('@uppy/compressor', () => ({ default: class {} }));
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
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
    selector({ setLocked: () => {} }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

import { useUppyUploader } from './new.uploader';

const renderUploader = (folderId: string | null) =>
  renderHook(() =>
    useUppyUploader({
      folderId,
      allowedFileTypes: 'image/*',
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
    })
  );

const savedFile = {
  id: 'file-1',
  path: '/uploads/asset.jpg',
  folderId: 'folder-42',
};

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve({ ok: true, json: async () => hoisted.limits });
    }
    return Promise.resolve({ ok: true, json: async () => savedFile });
  });
});

describe('useUppyUploader — Transloadit saves', () => {
  const transloaditComplete = (userMeta: Record<string, unknown>) => ({
    successful: [],
    transloadit: [
      {
        results: {
          ':original': [
            {
              url: 'https://cdn.example.com/uploads/asset.jpg',
              name: 'asset.jpg',
              user_meta: { addedOrder: 0, ...userMeta },
            },
          ],
        },
      },
    ],
  });

  it('sends the folder the batch was uploaded into on every save-media body', async () => {
    renderUploader('folder-42');

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete({ folderId: 'folder-42' })
    );

    expect(mockFetch).toHaveBeenCalledWith('/files/save-media', {
      method: 'POST',
      body: JSON.stringify({
        name: 'asset.jpg',
        originalName: 'asset.jpg',
        path: 'https://cdn.example.com/uploads/asset.jpg',
        folderId: 'folder-42',
      }),
    });
  });

  it('falls back to the open folder when the result carries no folder metadata', async () => {
    renderUploader('folder-7');

    await hoisted.FakeUppy.instance.emit('complete', transloaditComplete({}));

    expect(mockFetch).toHaveBeenCalledWith(
      '/files/save-media',
      expect.objectContaining({ body: expect.stringContaining('"folderId":"folder-7"') })
    );
  });

  it('leaves folderId off the body for a root upload', async () => {
    renderUploader(null);

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete({ folderId: '' })
    );

    expect(mockFetch.mock.calls.find(([url]) => url === '/files/save-media')?.[1].body).toBe(
      JSON.stringify({
        name: 'asset.jpg',
        originalName: 'asset.jpg',
        path: 'https://cdn.example.com/uploads/asset.jpg',
      })
    );
  });

  it('keeps a root upload at the root when another folder is open at completion', async () => {
    renderUploader('folder-99');

    await hoisted.FakeUppy.instance.emit(
      'complete',
      transloaditComplete({ folderId: '' })
    );

    expect(mockFetch.mock.calls.find(([url]) => url === '/files/save-media')?.[1].body).toBe(
      JSON.stringify({
        name: 'asset.jpg',
        originalName: 'asset.jpg',
        path: 'https://cdn.example.com/uploads/asset.jpg',
      })
    );
  });
});
