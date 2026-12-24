import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MB = 1024 * 1024;

const mockToast = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: '',
    disableImageCompression: true,
    transloadit: [] as never[],
  }),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => unknown) =>
    selector({ acquireLock: (): undefined => undefined, releaseLock: (): undefined => undefined }),
}));

vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    // Mirror i18next: interpolated values are HTML-escaped unless the caller
    // opts out with `interpolation: { escapeValue: false }`.
    useT: () => (
      _key: string,
      fallback: string,
      params?: Record<string, unknown>
    ) => {
      if (!params) return fallback;
      const values: Record<string, unknown> = { ...params };
      const escapeValue =
        (values.interpolation as { escapeValue?: boolean } | undefined)
          ?.escapeValue !== false;
      delete values.interpolation;
      const escape = (value: string) =>
        escapeValue
          ? value
              .replaceAll('&', '&amp;')
              .replaceAll('<', '&lt;')
              .replaceAll('>', '&gt;')
              .replaceAll('"', '&quot;')
              .replaceAll("'", '&#39;')
              .replaceAll('/', '&#x2F;')
          : value;
      return Object.entries(values).reduce(
        (text, [name, value]) =>
          text.replaceAll(`{{${name}}}`, escape(String(value))),
        fallback
      );
    },
  })
);

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 * MB,
  image: { maxBytes: 10 * MB },
  video: { maxBytes: 1024 * MB },
  audio: { maxBytes: 50 * MB },
  document: { maxBytes: 50 * MB },
};

const makeFile = (name: string, type: string, size = 1000) => {
  const file = new File(['content'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  return file;
};

const renderUploader = (allowedFileTypes = 'image/*') => {
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes,
    })
  );
  return view.result.current;
};

beforeEach(() => {
  mockToast.mockReset();
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({ ok: true, json: async () => limits });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader disallowed-type info message', () => {
  it('shows literal MIME values in the Uppy info banner', async () => {
    const uppy = renderUploader();
    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/files/limits')
    );
    const info = vi.spyOn(uppy, 'info');
    const log = vi.spyOn(uppy, 'log');

    await act(async () => {
      uppy.addFile(makeFile('report.pdf', 'application/pdf'));
    });

    const message =
      'File type "application/pdf" is not allowed for file "report.pdf". Allowed types: image/*';
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(message, 'error', 5000)
    );
    expect(log).toHaveBeenCalledWith(message, 'error');
  });

  it('shows literal MIME values for concrete allowed types too', async () => {
    const uppy = renderUploader('image/png,video/mp4');
    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/files/limits')
    );
    const info = vi.spyOn(uppy, 'info');
    const log = vi.spyOn(uppy, 'log');

    await act(async () => {
      uppy.addFile(makeFile('clip.mov', 'video/quicktime'));
    });

    const message =
      'File type "video/quicktime" is not allowed for file "clip.mov". Allowed types: image/png,video/mp4';
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(message, 'error', 5000)
    );
    expect(log).toHaveBeenCalledWith(message, 'error');
  });
});
