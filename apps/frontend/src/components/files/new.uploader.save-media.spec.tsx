import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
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

    once(event: string, callback: (...args: any[]) => any) {
      const wrapper = (...args: any[]) => {
        this.handlers[event] = (this.handlers[event] || []).filter(
          (handler) => handler !== wrapper
        );
        return callback(...args);
      };
      (this.handlers[event] ||= []).push(wrapper);
    }

    // The release uploader removes successful files by iterating its plugins
    // and waiting for thumbnails when one is still generating. This fake
    // registers no plugins, so removal is immediate and this is a no-op.
    iteratePlugins(_callback: (plugin: any) => void) {}

    removeFile(id: string) {
      delete this.files[id];
    }

    setFileMeta() {}

    setFileState() {}

    setOptions() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] };
    }

    clear() {}

    log() {}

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
    transloadit: ['transloadit-key'],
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
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: () => undefined,
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 50 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const savedMedia = (id: string, name: string) => ({
  id,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type: 'image',
  folderId: null,
});

const transloaditComplete = (files: Array<{ id: string; name: string }>) => ({
  successful: files.map((file, order) => ({
    id: file.id,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [],
  transloadit: [
    {
      results: {
        ':original': files.map((file, order) => ({
          url: `https://cdn.test/${file.name}`,
          name: file.name,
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
  json: async () => body,
});

const renderUploader = () => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onFileUploadError = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onFileUploadError,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
    })
  );
  return {
    onUploadSuccess,
    onFileUploadSuccess,
    onFileUploadError,
    onStart,
    onEnd,
  };
};

const saveMediaBodies = () =>
  (h.fetch as any).mock.calls
    .filter(([url]: [string]) => url === '/files/save-media')
    .map(([, init]: [string, RequestInit]) => JSON.parse(String(init.body)));

beforeEach(() => {
  h.instances = [];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return okResponse(limits);
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    return okResponse(savedMedia(`media-${body.name}`, body.name));
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit save-media refusals', () => {
  it.each([402, 404, 429, 500])(
    'does not report a %i save-media response as a saved file',
    async (status) => {
      h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/files/limits') return okResponse(limits);
        return refusedResponse(status, {
          message: 'Storage quota exceeded',
          error: 'Payment Required',
        });
      });
      const { onUploadSuccess, onFileUploadSuccess, onEnd } = renderUploader();
      await act(async () => {});
      const uppy = h.instances[0];

      await act(async () => {
        await uppy.emit(
          'complete',
          transloaditComplete([{ id: 'file-1', name: 'a.png' }])
        );
      });

      expect(saveMediaBodies()).toEqual([
        {
          name: 'a.png',
          originalName: 'a.png',
          path: 'https://cdn.test/a.png',
        },
      ]);
      expect(onFileUploadSuccess).not.toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(h.toast).toHaveBeenCalledWith('Storage quota exceeded', 'warning');
      expect(onEnd).toHaveBeenCalled();
      expect(h.setLocked).toHaveBeenLastCalledWith(false);
    }
  );

  it('falls back to the generic upload failure when the refusal has no message', async () => {
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      return {
        ok: false,
        status: 500,
        json: async () => {
          throw new Error('not json');
        },
      };
    });
    const { onUploadSuccess } = renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([{ id: 'file-1', name: 'a.png' }])
      );
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith('Upload failed', 'warning');
  });

  it('keeps a saved row when another result is refused', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.name === 'b.png') {
        return refusedResponse(402, { message: 'Storage quota exceeded' });
      }
      return okResponse(savedMedia(`media-${body.name}`, body.name));
    });
    const { onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          { id: 'file-1', name: 'a.png' },
          { id: 'file-2', name: 'b.png' },
        ])
      );
    });

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'a.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledWith('Storage quota exceeded', 'warning');
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('still reports every saved row when every save succeeds', async () => {
    const { onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});
    const uppy = h.instances[0];

    await act(async () => {
      await uppy.emit(
        'complete',
        transloaditComplete([
          { id: 'file-1', name: 'a.png' },
          { id: 'file-2', name: 'b.png' },
        ])
      );
    });

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
      expect.objectContaining({ name: 'b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });
});
