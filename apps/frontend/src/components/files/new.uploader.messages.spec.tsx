import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MB = 1024 * 1024;

const h = vi.hoisted(() => ({
  toast: vi.fn(),
  locked: false,
  pendingOperations: new Set<string>(),
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
}));

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {
    prepareUpload() {}
  },
}));
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({
    plugin: class FakeUploadPlugin {
      id = 'FakeUpload';
      type = 'uploader';
      install() {}
      update() {}
    },
    options: {},
  }),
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
      beginPendingOperation: (operationId: string) => {
        h.pendingOperations.add(operationId);
        h.locked = true;
      },
      endPendingOperation: (operationId: string) => {
        h.pendingOperations.delete(operationId);
        h.locked = h.pendingOperations.size > 0;
      },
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

const makeFile = (name: string, type: string, size: number) => {
  const file = new File(['content'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  return file;
};

const renderUploader = async () => {
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes: 'image/*',
    })
  );
  await waitFor(() => expect(h.fetch).toHaveBeenCalledWith('/files/limits'));
  // Let the fetched limits land in the uploader's ref before adding a file.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const uppy = view.result.current;
  return {
    uppy,
    info: vi.spyOn(uppy, 'info'),
    log: vi.spyOn(uppy, 'log'),
  };
};

beforeEach(() => {
  h.toast.mockReset();
  h.pendingOperations.clear();
  h.locked = false;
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

describe('useUppyUploader rejection messages', () => {
  it('names a disallowed file literally instead of HTML-escaping it', async () => {
    const { uppy, info, log } = await renderUploader();

    act(() => {
      uppy.addFile(
        makeFile('a&b <draft>.pdf', 'application/pdf', 10)
      );
    });

    const message =
      'File type "application/pdf" is not allowed for file "a&b <draft>.pdf". Allowed types: image/*';
    await waitFor(() => expect(info).toHaveBeenCalledWith(message, 'error', 5000));
    expect(log).toHaveBeenCalledWith(message, 'error');
  });

  it('names an over-limit file literally instead of HTML-escaping it', async () => {
    const { uppy, info, log } = await renderUploader();

    act(() => {
      uppy.addFile(
        makeFile("a&b's <photo>.png", 'image/png', 11 * MB)
      );
    });

    const message =
      "a&b's <photo>.png is 11 MB; the image limit is 10 MB.";
    await waitFor(() => expect(info).toHaveBeenCalledWith(message, 'error', 5000));
    expect(log).toHaveBeenCalledWith(message, 'error');
  });
});
