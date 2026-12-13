import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_ALLOWED_MIME_TYPES } from '@postmill-ai/helpers/upload-limits.client';

const mockToast = vi.fn();
const mockSetLocked = vi.fn();
const mockTransloadit: string[] = [];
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
    transloadit: mockTransloadit,
  }),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: { setLocked: (locked: boolean) => void }) => unknown) =>
    selector({ setLocked: mockSetLocked }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  // Mirror i18next: interpolated values are HTML-escaped unless the caller
  // opts out with `interpolation: { escapeValue: false }`.
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) => {
    if (!vars) return fallback;
    const values: Record<string, unknown> = { ...vars };
    const escapeValue =
      (values.interpolation as { escapeValue?: boolean } | undefined)?.escapeValue !==
      false;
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
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, escape(String(value))),
      fallback
    );
  },
}));

import { useUppyUploader } from './new.uploader';

class FakeXMLHttpRequest {
  static requests: FakeXMLHttpRequest[] = [];

  method = '';
  url = '';
  body: FormData | null = null;
  status = 0;
  statusText = '';
  responseText = '';
  responseType = '';
  withCredentials = false;
  aborted = false;
  headers: Record<string, string> = {};
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = {
    onprogress: null,
  };
  onload: () => Promise<void> = async () => {};
  onerror: () => void = () => {};

  constructor() {
    FakeXMLHttpRequest.requests.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(key: string, value: string) {
    this.headers[key] = value;
  }

  send(body: FormData) {
    this.body = body;
  }

  abort() {
    this.aborted = true;
  }

  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total } as ProgressEvent);
  }

  async succeed(body: Record<string, unknown>) {
    this.status = 200;
    this.responseText = JSON.stringify(body);
    await this.onload();
  }

  async fail(status: number, body: Record<string, unknown>) {
    this.status = status;
    this.statusText = status === 400 ? 'Bad Request' : 'Internal Server Error';
    this.responseText = JSON.stringify(body);
    await this.onload();
  }

  networkFail() {
    this.status = 0;
    this.statusText = '';
    this.responseText = '';
    this.onerror();
  }
}

const limits = {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 10 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
};

const makeFile = (name: string, type: string, size = 1000) => {
  const file = new File(['content'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  return file;
};

const savedFile = (id: string, name: string, type = 'image') => ({
  id,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null,
  type,
});

const requestNamed = (name: string, occurrence = 0) =>
  FakeXMLHttpRequest.requests.filter(
    (request) => (request.body?.get('file') as File | null)?.name === name
  )[occurrence];

const setup = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onFileUploadError = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const view = renderHook(
    (current: Record<string, unknown>) =>
      useUppyUploader({
        allowedFileTypes: Array.from(UPLOAD_ALLOWED_MIME_TYPES).join(','),
        onUploadSuccess,
        onFileUploadSuccess,
        onFileUploadError,
        onStart,
        onEnd,
        ...current,
      }),
    { initialProps: { folderId: null, ...props } }
  );
  return {
    uppy: view.result.current,
    unmount: view.unmount,
    rerender: view.rerender,
    onUploadSuccess,
    onFileUploadSuccess,
    onFileUploadError,
    onStart,
    onEnd,
  };
};

beforeEach(() => {
  FakeXMLHttpRequest.requests = [];
  mockToast.mockClear();
  mockSetLocked.mockClear();
  mockTransloadit.length = 0;
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({ ok: true, json: async () => limits });
  vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useUppyUploader', () => {
  it('rejects oversized and unsupported videos before creating a request', async () => {
    const { uppy } = setup({ validateBeforeAdd: true });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    expect(() =>
      uppy.addFile(makeFile('huge.mp4', 'video/mp4', 1.5 * 1024 ** 3))
    ).toThrow();
    expect(mockToast).toHaveBeenCalledWith(
      'huge.mp4 is 1.5 GB; the video limit is 1 GB.',
      'warning'
    );

    expect(() => uppy.addFile(makeFile('legacy.avi', 'video/x-msvideo'))).toThrow();
    expect(mockToast).toHaveBeenCalledWith(
      'legacy.avi: Only MP4, WebM and MOV videos are supported.',
      'warning'
    );
    expect(FakeXMLHttpRequest.requests).toHaveLength(0);
  });

  it('uses the composer allowlist instead of claiming MOV and WebM are supported', async () => {
    const { uppy } = setup({
      validateBeforeAdd: true,
      allowedFileTypes: 'image/*,video/mp4',
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    for (const [name, type] of [
      ['clip.mov', 'video/quicktime'],
      ['clip.webm', 'video/webm'],
    ] as const) {
      expect(() => uppy.addFile(makeFile(name, type))).toThrow();
      expect(mockToast).toHaveBeenCalledWith(
        `File type "${type}" is not allowed for file "${name}". Allowed types: image/*,video/mp4`,
        'warning'
      );
    }
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.stringContaining('Only MP4, WebM and MOV'),
      'warning'
    );
    expect(FakeXMLHttpRequest.requests).toHaveLength(0);
  });

  it('reports globally unsupported types as type errors, not size errors', async () => {
    const { uppy } = setup({
      validateBeforeAdd: true,
      allowedFileTypes: 'image/*',
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    expect(() => uppy.addFile(makeFile('legacy.jpg', 'image/jpg'))).toThrow();
    expect(mockToast).toHaveBeenCalledWith(
      'File type "image/jpg" is not allowed for file "legacy.jpg". Allowed types: image/*',
      'warning'
    );
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.stringContaining('limit is'),
      'warning'
    );
    expect(FakeXMLHttpRequest.requests).toHaveLength(0);
  });

  it('shows literal MIME values in the disallowed-type warning toast', async () => {
    const { uppy } = setup({ allowedFileTypes: 'image/*' });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    uppy.addFile(makeFile('report.pdf', 'application/pdf'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'File type "application/pdf" is not allowed for file "report.pdf". Allowed types: image/*',
        'warning'
      )
    );
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.stringContaining('&#x2F;'),
      'warning'
    );
    expect(FakeXMLHttpRequest.requests).toHaveLength(0);
  });

  it('reports real XHR progress and aborts only the cancelled file', async () => {
    const { uppy, onFileUploadSuccess } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
    });
    const id = uppy.addFile(makeFile('large.mp4', 'video/mp4', 200 * 1024 ** 2));
    expect(mockSetLocked).toHaveBeenLastCalledWith(true);
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    act(() => FakeXMLHttpRequest.requests[0].progress(50 * 1024 ** 2, 200 * 1024 ** 2));
    expect(uppy.getFile(id).progress.percentage).toBe(25);

    act(() => uppy.removeFile(id));
    expect(uppy.getState().files[id]).toBeUndefined();
    expect(FakeXMLHttpRequest.requests[0].aborted).toBe(true);
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(mockSetLocked).toHaveBeenLastCalledWith(false));
  });

  it('keeps a readable failed file for retry while other files finish independently', async () => {
    const {
      uppy,
      onUploadSuccess,
      onFileUploadSuccess,
      onFileUploadError,
    } = setup({ validateBeforeAdd: true, preserveFilesOnError: true, folderId: 'folder-1' });

    uppy.addFile(makeFile('first.png', 'image/png'));
    const failedId = uppy.addFile(makeFile('middle.mp4', 'video/mp4'));
    uppy.addFile(makeFile('third.png', 'image/png'));
    await waitFor(() => {
      expect(requestNamed('first.png')).toBeDefined();
      expect(requestNamed('middle.mp4')).toBeDefined();
      expect(requestNamed('third.png')).toBeDefined();
    });
    expect(requestNamed('first.png').body?.get('folderId')).toBe('folder-1');

    await act(async () => {
      await requestNamed('middle.mp4').fail(400, { message: 'Storage is full' });
      await requestNamed('first.png').succeed(savedFile('saved-1', 'first.png'));
      await requestNamed('third.png').succeed(savedFile('saved-3', 'third.png'));
    });
    await waitFor(() => expect(onFileUploadError).toHaveBeenCalled());
    await waitFor(() => expect(onUploadSuccess).toHaveBeenCalled());
    await waitFor(() => expect(onFileUploadSuccess).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockSetLocked).toHaveBeenLastCalledWith(false));
    expect(uppy.getFile(failedId).error).toBe('Storage is full');
    expect(onFileUploadError.mock.calls[0][1]).toBe('Storage is full');
    expect(JSON.stringify(uppy.getState().info)).not.toContain('{"message"');
    expect(uppy.getState().files[failedId]).toBeDefined();

    let retryPromise: Promise<unknown> | undefined;
    act(() => {
      retryPromise = uppy.retryUpload(failedId);
    });
    await waitFor(() => expect(requestNamed('middle.mp4', 1)).toBeDefined());
    await act(async () => {
      await requestNamed('middle.mp4', 1).succeed(savedFile('saved-2', 'middle.mp4', 'video'));
      await retryPromise;
    });
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'saved-2' }),
      expect.objectContaining({ id: failedId })
    );
    await waitFor(() => expect(uppy.getState().files[failedId]).toBeUndefined());
  });

  it('keeps successful files available to thumbnail generation until the batch completes', async () => {
    const { uppy, onFileUploadSuccess } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
    });
    const id = uppy.addFile(makeFile('first.png', 'image/png'));
    const onUploadSuccessEvent = vi.fn(() => {
      expect(uppy.getFile(id)).toBeDefined();
    });
    uppy.on('upload-success', onUploadSuccessEvent);
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].succeed(savedFile('saved-1', 'first.png'));
    });
    expect(onUploadSuccessEvent).toHaveBeenCalled();
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'saved-1' }),
      expect.objectContaining({ id })
    );
    expect(uppy.getState().files[id]).toBeUndefined();
  });

  it('does not automatically retry a 4xx and unlocks after failure and removal', async () => {
    const { uppy, onFileUploadError } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
    });
    const id = uppy.addFile(makeFile('rejected.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].fail(400, { message: 'Upload rejected' });
    });
    await waitFor(() => expect(onFileUploadError).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(FakeXMLHttpRequest.requests).toHaveLength(1);
    expect(uppy.getFile(id).error).toBe('Upload rejected');
    await waitFor(() => expect(mockSetLocked).toHaveBeenLastCalledWith(false));

    act(() => uppy.removeFile(id));
    expect(uppy.getState().files[id]).toBeUndefined();
    expect(mockSetLocked).toHaveBeenLastCalledWith(false);
  });

  it.each(['network', 500] as const)('retries a transient %s failure', async (failure) => {
    const { uppy } = setup({ validateBeforeAdd: true, preserveFilesOnError: true });
    uppy.addFile(makeFile('transient.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      if (failure === 'network') {
        FakeXMLHttpRequest.requests[0].networkFail();
      } else {
        await FakeXMLHttpRequest.requests[0].fail(failure, { message: 'Temporary failure' });
      }
    });
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(2));
  });

  it('retains the existing clear-on-error behavior by default', async () => {
    const { uppy } = setup({ validateBeforeAdd: true });
    uppy.addFile(makeFile('first.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].fail(400, { message: 'Upload rejected' });
    });
    await waitFor(() => expect(uppy.getFiles()).toHaveLength(0));
    await waitFor(() => expect(mockSetLocked).toHaveBeenLastCalledWith(false));
  });

  it('cancels an in-flight upload when the owning editor unmounts', async () => {
    const { uppy, unmount } = setup({ validateBeforeAdd: true });
    uppy.addFile(makeFile('cancelled.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    unmount();

    expect(FakeXMLHttpRequest.requests[0].aborted).toBe(true);
    expect(uppy.getFiles()).toHaveLength(0);
  });

  it('does not deliver a late completion after unmount', async () => {
    const { uppy, unmount, onUploadSuccess } = setup({ validateBeforeAdd: true });
    uppy.addFile(makeFile('late.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    unmount();
    await act(async () => {
      await FakeXMLHttpRequest.requests[0].succeed(savedFile('saved-late', 'late.png'));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
  });

  it('delivers a completion while the editor is still mounted', async () => {
    const { uppy, onUploadSuccess } = setup({ validateBeforeAdd: true });
    uppy.addFile(makeFile('mounted.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].succeed(savedFile('saved-mounted', 'mounted.png'));
    });

    await waitFor(() =>
      expect(onUploadSuccess).toHaveBeenCalledWith([
        savedFile('saved-mounted', 'mounted.png'),
      ])
    );
  });
});

describe('useUppyUploader save-media responses', () => {
  const savedMedia = (name: string) => ({
    id: `media-${name}`,
    name,
    originalName: name,
    path: `/uploads/${name}`,
    thumbnail: null,
    type: 'image',
  });

  const completeTransloaditBatch = (names: string[]) => ({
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

  const runTransloaditBatch = (uppy: any, names: string[]) => {
    act(() => {
      uppy.emit('complete', completeTransloaditBatch(names));
    });
  };

  const saveResponse = (options: {
    ok: boolean;
    status: number;
    body: unknown;
  }) => ({
    ok: options.ok,
    status: options.status,
    json: vi.fn(async () => options.body),
  });

  const serveSaveMedia = (
    handler: (name: string) => { ok: boolean; status: number; body: unknown }
  ) => {
    mockFetch.mockImplementation((url: string, init?: { body?: unknown }) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, json: async () => limits });
      }
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        return Promise.resolve(saveResponse(handler(name)));
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
  };

  it.each([403, 404, 500])(
    'treats a %i JSON error envelope as a failed save and names the file',
    async (status) => {
      mockTransloadit.push('transloadit-key');
      const refused = saveResponse({
        ok: false,
        status,
        body: { statusCode: status, message: 'save refused' },
      });
      mockFetch.mockImplementation((url: string) => {
        if (url === '/files/limits') {
          return Promise.resolve({ ok: true, json: async () => limits });
        }
        if (url === '/files/save-media') return Promise.resolve(refused);
        return Promise.resolve({ ok: true, json: async () => ({}) });
      });

      const { uppy, onUploadSuccess } = setup();
      await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

      runTransloaditBatch(uppy, ['a.png']);

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(
          'Could not save the uploaded media "a.png".',
          'warning'
        )
      );
      expect(refused.json).not.toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(mockSetLocked).toHaveBeenLastCalledWith(false);
    }
  );

  it('delivers the rows that saved and names the refused file literally', async () => {
    mockTransloadit.push('transloadit-key');
    const refusedName = "a&b'<c>.mp4";
    serveSaveMedia((name) =>
      name === refusedName
        ? {
            ok: false,
            status: 429,
            body: { statusCode: 429, message: 'Quota exceeded' },
          }
        : { ok: true, status: 200, body: savedMedia(name) }
    );

    const { uppy, onUploadSuccess, onFileUploadSuccess } = setup();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    runTransloaditBatch(uppy, ['ok.png', refusedName]);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        `Saved 1 of 2 files. Could not save: ${refusedName}`,
        'warning'
      )
    );
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-ok.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-ok.png' })
    );
    expect(mockSetLocked).toHaveBeenLastCalledWith(false);
  });

  it('settles a rejected save so the other rows are still delivered', async () => {
    mockTransloadit.push('transloadit-key');
    mockFetch.mockImplementation((url: string, init?: { body?: unknown }) => {
      if (url === '/files/limits') {
        return Promise.resolve({ ok: true, json: async () => limits });
      }
      if (url === '/files/save-media') {
        const { name } = JSON.parse(String(init?.body));
        if (name === 'b.png') {
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        return Promise.resolve(
          saveResponse({ ok: true, status: 200, body: savedMedia(name) })
        );
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { uppy, onUploadSuccess } = setup();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    runTransloaditBatch(uppy, ['a.png', 'b.png']);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Saved 1 of 2 files. Could not save: b.png',
        'warning'
      )
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(mockSetLocked).toHaveBeenLastCalledWith(false);
  });

  it('emits the warning before invoking the host callback', async () => {
    mockTransloadit.push('transloadit-key');
    serveSaveMedia((name) =>
      name === 'b.png'
        ? { ok: false, status: 500, body: { statusCode: 500, message: 'boom' } }
        : { ok: true, status: 200, body: savedMedia(name) }
    );

    const order: string[] = [];
    mockToast.mockImplementation(() => order.push('warning'));
    const { uppy, onUploadSuccess } = setup();
    onUploadSuccess.mockImplementation(() => order.push('success'));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    runTransloaditBatch(uppy, ['a.png', 'b.png']);

    await waitFor(() => expect(order).toEqual(['warning', 'success']));
    expect(mockToast).toHaveBeenCalledWith(
      'Saved 1 of 2 files. Could not save: b.png',
      'warning'
    );
    expect(mockSetLocked).toHaveBeenLastCalledWith(false);
  });

  it('confirms a fully successful batch without a warning', async () => {
    mockTransloadit.push('transloadit-key');
    serveSaveMedia((name) => ({
      ok: true,
      status: 200,
      body: savedMedia(name),
    }));

    const { uppy, onUploadSuccess, onFileUploadSuccess } = setup();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    runTransloaditBatch(uppy, ['a.png', 'b.png']);

    await waitFor(() => expect(onUploadSuccess).toHaveBeenCalledTimes(1));
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.stringContaining('Could not save'),
      'warning'
    );
    expect(mockSetLocked).toHaveBeenLastCalledWith(false);
  });
});
