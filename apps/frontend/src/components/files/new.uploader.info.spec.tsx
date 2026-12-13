import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MB = 1024 * 1024;

const h = vi.hoisted(() => ({
  instances: [] as any[],
  info: vi.fn(),
  log: vi.fn(),
  toast: vi.fn(),
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    preprocessors: ((ids: string[]) => Promise<void>)[] = [];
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

    addPreProcessor(fn: (ids: string[]) => Promise<void>) {
      this.preprocessors.push(fn);
    }

    use() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}

    log(message: string, type?: string) {
      h.log(message, type);
    }

    info(message: string, type?: string, ttl?: number) {
      h.info(message, type, ttl);
    }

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
      const file = this.files[id];
      if (!file) return;
      delete this.files[id];
      this.emit('file-removed', file);
    }

    clear() {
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
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: [],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));
vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    // Mirror i18next: interpolated values are HTML-escaped unless the caller
    // opts out with `interpolation: { escapeValue: false }`.
    useT: () => (
      _key: string,
      fallback?: string,
      params?: Record<string, unknown>
    ) => {
      const values: Record<string, unknown> = { ...(params || {}) };
      const escapeValue =
        (values.interpolation as { escapeValue?: boolean } | undefined)
          ?.escapeValue !== false;
      delete values.interpolation;
      return String(fallback || _key).replace(/{{(\w+)}}/g, (match, name) => {
        if (!(name in values)) return match;
        const value = String(values[name]);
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
  })
);
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      setLocked: () => undefined,
    }),
}));

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * MB,
  image: { maxBytes: 10 * MB },
  video: { maxBytes: 1024 * MB },
  audio: { maxBytes: 50 * MB },
  document: { maxBytes: 50 * MB },
};

const renderUploader = (allowedFileTypes = 'image/*') => {
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes,
    })
  );
  return h.instances[0];
};

const addFile = (uppy: any, file: Record<string, unknown>) => {
  let id = '';
  act(() => {
    id = uppy.addFile(file);
  });
  return id;
};

const runPreprocessor = async (uppy: any, index: number, ids: string[]) => {
  await act(async () => {
    await uppy.preprocessors[index](ids).catch(() => undefined);
  });
};

beforeEach(() => {
  h.instances = [];
  h.info.mockReset();
  h.log.mockReset();
  h.toast.mockReset();
  h.fetch = vi.fn((url: string) => {
    if (url === '/files/limits') {
      return Promise.resolve({ json: async () => limits });
    }
    return Promise.resolve({ json: async () => ({}) });
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader disallowed-type info message', () => {
  it('shows literal MIME values in the Uppy info banner', async () => {
    const uppy = renderUploader();
    await act(async () => {});

    const id = addFile(uppy, {
      id: 'file-pdf',
      name: 'report.pdf',
      type: 'application/pdf',
      size: 10,
    });
    await runPreprocessor(uppy, 0, [id]);

    expect(h.info).toHaveBeenCalledWith(
      'File type "application/pdf" is not allowed for file "report.pdf". Allowed types: image/*',
      'error',
      5000
    );
    expect(h.log).toHaveBeenCalledWith(
      'File type "application/pdf" is not allowed for file "report.pdf". Allowed types: image/*',
      'error'
    );
  });

  it('shows literal MIME values for concrete allowed types too', async () => {
    const uppy = renderUploader('image/png,video/mp4');
    await act(async () => {});

    const id = addFile(uppy, {
      id: 'file-mov',
      name: 'clip.mov',
      type: 'video/quicktime',
      size: 10,
    });
    await runPreprocessor(uppy, 0, [id]);

    expect(h.info).toHaveBeenCalledWith(
      'File type "video/quicktime" is not allowed for file "clip.mov". Allowed types: image/png,video/mp4',
      'error',
      5000
    );
  });
});
