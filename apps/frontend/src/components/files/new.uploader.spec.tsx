import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_ALLOWED_MIME_TYPES } from '@postmill-ai/helpers/upload-limits.client';

const mockToast = vi.fn();
const mockSetLocked = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

const variablesMock = vi.hoisted(() => ({
  backendUrl: '',
  disableImageCompression: true,
  transloadit: [] as string[],
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => variablesMock,
}));

// The local XHR plugin is the real one; only the Transloadit run is replaced
// with an uploader that stays in flight so a spec can settle a run by hand and
// hold the save-media phase open.
vi.mock('@postmill-ai/react/helpers/uppy.upload', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@postmill-ai/react/helpers/uppy.upload')>();
  class HangingUploader {
    type = 'uploader';
    id = 'HangingUploader';
    constructor(private uppy: any) {}
    install() {
      this.uppy.addUploader(() => new Promise(() => {}));
    }
    update() {}
    afterUpdate() {}
  }
  return {
    ...actual,
    getUppyUploadPlugin: (provider: string, ...args: any[]) =>
      provider === 'transloadit'
        ? { plugin: HangingUploader, options: {} }
        : (actual.getUppyUploadPlugin as any)(provider, ...args),
  };
});

const readErrorMessageControl = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
}));

vi.mock(
  '@postmill-ai/frontend/components/media-tools/designer/read-error-message',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@postmill-ai/frontend/components/media-tools/designer/read-error-message')
      >();
    return {
      readErrorMessage: async (res: Response, fallback: string) => {
        if (readErrorMessageControl.gate) await readErrorMessageControl.gate;
        return actual.readErrorMessage(res, fallback);
      },
    };
  }
);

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
  variablesMock.transloadit = [];
  readErrorMessageControl.gate = null;
  mockToast.mockClear();
  mockSetLocked.mockClear();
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

  it('delivers a failed file retried by the next batch instead of saving it silently', async () => {
    const { uppy, onUploadSuccess, onFileUploadError } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
      folderId: 'folder-1',
    });

    const retriedId = uppy.addFile(makeFile('retried.png', 'image/png'));
    await waitFor(() => expect(requestNamed('retried.png')).toBeDefined());
    await act(async () => {
      await requestNamed('retried.png').fail(400, { message: 'Temporary failure' });
    });
    await waitFor(() => expect(onFileUploadError).toHaveBeenCalled());
    expect(uppy.getFile(retriedId).error).toBe('Temporary failure');

    // Adding the next batch makes Uppy retry the retained failure first, then
    // upload its own file. Uppy discards the retry result once the new batch
    // exists, so the retried media would otherwise be saved without delivery.
    uppy.addFile(makeFile('next.png', 'image/png'));
    await waitFor(() => expect(requestNamed('retried.png', 1)).toBeDefined());
    await act(async () => {
      await requestNamed('retried.png', 1).succeed(savedFile('saved-retry', 'retried.png'));
    });
    await waitFor(() => expect(requestNamed('next.png')).toBeDefined());
    await act(async () => {
      await requestNamed('next.png').succeed(savedFile('saved-next', 'next.png'));
    });

    await waitFor(() => expect(onUploadSuccess).toHaveBeenCalled());
    const delivered = onUploadSuccess.mock.calls.at(-1)?.[0];
    expect(delivered).toHaveLength(2);
    expect(delivered).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'saved-retry' }),
        expect.objectContaining({ id: 'saved-next' }),
      ])
    );
    expect(uppy.getFiles()).toHaveLength(0);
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

  it('removes only the failed file by default and releases the lock when idle', async () => {
    const { uppy, onEnd } = setup({ validateBeforeAdd: true });
    const failedId = uppy.addFile(makeFile('first.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].fail(400, { message: 'Upload rejected' });
    });
    await waitFor(() => expect(uppy.getState().files[failedId]).toBeUndefined());
    await waitFor(() => expect(mockSetLocked).toHaveBeenLastCalledWith(false));
    expect(onEnd).toHaveBeenCalled();
  });

  it('keeps the server-provided reason and host callback in default mode', async () => {
    const { uppy, onFileUploadError, onEnd } = setup({ validateBeforeAdd: true });
    const failedId = uppy.addFile(makeFile('first.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].fail(400, { message: 'Storage is full' });
    });

    await waitFor(() =>
      expect(onFileUploadError).toHaveBeenCalledWith(
        expect.objectContaining({ id: failedId }),
        'Storage is full'
      )
    );
    await waitFor(() => expect(uppy.getState().files[failedId]).toBeUndefined());
    expect(JSON.stringify(uppy.getState().info)).toContain('Storage is full');
    await waitFor(() => expect(mockSetLocked).toHaveBeenLastCalledWith(false));
    expect(onEnd).toHaveBeenCalled();
  });

  it('waits for the failure reason before completion removes the file', async () => {
    let openGate!: () => void;
    readErrorMessageControl.gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    const { uppy, onFileUploadError, onUploadSuccess } = setup({
      validateBeforeAdd: true,
    });
    const failedId = uppy.addFile(makeFile('first.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].fail(400, { message: 'Storage is full' });
    });

    // The run has settled but the response read is still pending: the file and
    // its reason must survive until the handler resumes.
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(uppy.getState().files[failedId]).toBeDefined();
    expect(onFileUploadError).not.toHaveBeenCalled();

    await act(async () => {
      openGate();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(onFileUploadError).toHaveBeenCalledWith(
        expect.objectContaining({ id: failedId }),
        'Storage is full'
      )
    );
    await waitFor(() =>
      expect(onUploadSuccess).toHaveBeenCalledWith([])
    );
    expect(uppy.getState().files[failedId]).toBeUndefined();
  });

  it('keeps a queued second batch when a file in the first batch fails', async () => {
    const { uppy, onUploadSuccess, onEnd } = setup({
      validateBeforeAdd: true,
      allowedFileTypes: 'image/*',
    });

    const failedId = uppy.addFile(makeFile('first.png', 'image/png'));
    await waitFor(() => expect(requestNamed('first.png')).toBeDefined());

    // A second batch is queued while the first batch is still in flight.
    const survivorId = uppy.addFile(makeFile('second.png', 'image/png'));
    await waitFor(() => expect(requestNamed('second.png')).toBeDefined());

    await act(async () => {
      await requestNamed('first.png').fail(400, { message: 'Upload rejected' });
    });

    // Only the failing file goes away; the second batch keeps uploading and
    // the composer stays locked until it settles.
    await waitFor(() => expect(uppy.getState().files[failedId]).toBeUndefined());
    expect(uppy.getState().files[survivorId]).toBeDefined();
    expect(mockSetLocked).toHaveBeenLastCalledWith(true);
    expect(onEnd).not.toHaveBeenCalled();

    await act(async () => {
      await requestNamed('second.png').succeed(savedFile('saved-second', 'second.png'));
    });

    await waitFor(() =>
      expect(onUploadSuccess).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'saved-second' }),
      ])
    );
    await waitFor(() => expect(mockSetLocked).toHaveBeenLastCalledWith(false));
    expect(onEnd).toHaveBeenCalled();
  });

  it('stays locked when a batch is pasted during the Transloadit save-media phase', async () => {
    variablesMock.transloadit = ['key', 'template'];

    let resolveSave!: (value: unknown) => void;
    const saveResponse = new Promise((resolve) => {
      resolveSave = resolve;
    });
    mockFetch.mockImplementation(async (url: string) => {
      if (url === '/files/limits') return { ok: true, json: async () => limits };
      if (url === '/files/save-media') return saveResponse;
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { uppy, onUploadSuccess, onEnd } = setup({
      validateBeforeAdd: true,
      allowedFileTypes: 'image/*',
    });

    const firstId = uppy.addFile(makeFile('first.png', 'image/png'));
    await waitFor(() => expect(uppy.getState().files[firstId]).toBeDefined());

    // Settle the first run by hand so its complete handler reaches the
    // awaited save-media call while the fake uploader stays in flight.
    act(() => {
      uppy.emit('complete', {
        successful: [uppy.getFile(firstId)],
        failed: [],
        uploadID: 'upload-1',
        transloadit: [
          {
            results: {
              optimized: [
                {
                  url: 'https://cdn.example/first.png',
                  name: 'first.png',
                  user_meta: { addedOrder: '0' },
                },
              ],
            },
          },
        ],
      });
    });

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/files/save-media', expect.anything())
    );

    // A second batch is pasted while the save-media calls are still pending.
    const survivorId = uppy.addFile(makeFile('second.png', 'image/png'));
    expect(uppy.getState().files[survivorId]).toBeDefined();

    await act(async () => {
      resolveSave({ ok: true, json: async () => savedFile('saved-1', 'first.png') });
      await Promise.resolve();
    });

    await waitFor(() => expect(onUploadSuccess).toHaveBeenCalled());
    // The first batch's snapshot of unsettled files predates the paste. The
    // composer must not unlock or end while the second batch is still running.
    expect(mockSetLocked).not.toHaveBeenLastCalledWith(false);
    expect(onEnd).not.toHaveBeenCalled();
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
