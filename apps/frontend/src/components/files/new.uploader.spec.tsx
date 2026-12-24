import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { UppyFile } from '@uppy/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_ALLOWED_MIME_TYPES } from '@postmill-ai/helpers/upload-limits.client';
import {
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceSaveBatch,
  isNoWorkspaceSaveBatchActive,
} from '@postmill-ai/frontend/components/layout/no.workspace';

const mockToast = vi.fn();
const mockAcquireLock = vi.fn();
const mockReleaseLock = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

const mockVariables = vi.hoisted(() => ({
  transloadit: [] as string[],
  disableImageCompression: true,
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: '',
    disableImageCompression: mockVariables.disableImageCompression,
    transloadit: mockVariables.transloadit,
  }),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (
    selector: (state: {
      acquireLock: (owner: string) => void;
      releaseLock: (owner: string) => void;
    }) => unknown
  ) => selector({ acquireLock: mockAcquireLock, releaseLock: mockReleaseLock }),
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
  thumbnail: null as null,
  type,
});

const requestNamed = (name: string, occurrence = 0) =>
  FakeXMLHttpRequest.requests.filter(
    (request) => (request.body?.get('file') as File | null)?.name === name
  )[occurrence];

const setup = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onUploadFinished = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onFileUploadError = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const view = renderHook(
    (current: Record<string, unknown>) =>
      useUppyUploader({
        allowedFileTypes: Array.from(UPLOAD_ALLOWED_MIME_TYPES).join(','),
        onUploadSuccess,
        onUploadFinished,
        onFileUploadSuccess,
        onFileUploadError,
        onStart,
        onEnd,
        ...current,
      }),
    { initialProps: { folderId: null, ...props } as Record<string, unknown> }
  );
  return {
    uppy: view.result.current,
    unmount: view.unmount,
    rerender: view.rerender,
    onUploadSuccess,
    onUploadFinished,
    onFileUploadSuccess,
    onFileUploadError,
    onStart,
    onEnd,
  };
};

beforeEach(() => {
  FakeXMLHttpRequest.requests = [];
  mockToast.mockClear();
  mockAcquireLock.mockClear();
  mockReleaseLock.mockClear();
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({ ok: true, json: async () => limits });
  mockVariables.transloadit = [];
  mockVariables.disableImageCompression = true;
  vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
});

afterEach(() => {
  while (isNoWorkspaceSaveBatchActive()) {
    endNoWorkspaceSaveBatch();
  }
  consumeNoWorkspaceRedirectPending();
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

  it('shows an oversized file name literally instead of HTML-escaping it', async () => {
    const { uppy } = setup({
      validateBeforeAdd: true,
      allowedFileTypes: 'application/pdf',
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));

    expect(() =>
      uppy.addFile(
        makeFile('R&D <final>.pdf', 'application/pdf', 60 * 1024 ** 2)
      )
    ).toThrow();

    const message = 'R&D <final>.pdf is 60 MB; the document limit is 50 MB.';
    expect(uppy.getState().info).toContainEqual(
      expect.objectContaining({ type: 'error', message })
    );
    expect(mockToast).toHaveBeenCalledWith(message, 'warning');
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
    expect(mockAcquireLock).toHaveBeenLastCalledWith(expect.any(String));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    act(() => FakeXMLHttpRequest.requests[0].progress(50 * 1024 ** 2, 200 * 1024 ** 2));
    expect(uppy.getFile(id).progress.percentage).toBe(25);

    act(() => uppy.removeFile(id));
    expect(uppy.getState().files[id]).toBeUndefined();
    expect(FakeXMLHttpRequest.requests[0].aborted).toBe(true);
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String)));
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
    await waitFor(() => expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String)));
    expect(uppy.getFile(failedId).error).toBe('Storage is full');
    expect(onFileUploadError.mock.calls[0][1]).toBe('Storage is full');
    expect(JSON.stringify(uppy.getState().info)).not.toContain('{"message"');
    expect(uppy.getState().files[failedId]).toBeDefined();

    // A per-file retry does not emit `complete`; the lock must be released by
    // the retry itself once no transfer remains.
    mockReleaseLock.mockClear();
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
    // A single-file retry never emits `complete`; the saved row must still be
    // forwarded so the host can post its persistent completion notice.
    expect(onUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'saved-2' }),
    ]);
    await waitFor(() => expect(uppy.getState().files[failedId]).toBeUndefined());
    await waitFor(() =>
      expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String))
    );
  });

  it('releases the NO_WORKSPACE deferral after a single-file retry fails', async () => {
    const { uppy } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
    });
    const id = uppy.addFile(makeFile('retry.png', 'image/png'));
    await waitFor(() => expect(requestNamed('retry.png')).toBeDefined());
    await act(async () => {
      await requestNamed('retry.png').fail(400, { message: 'Temporary failure' });
    });
    await waitFor(() =>
      expect(isNoWorkspaceSaveBatchActive()).toBe(false)
    );

    let retryPromise: Promise<unknown> | undefined;
    act(() => {
      retryPromise = uppy.retryUpload(id);
    });
    await waitFor(() => expect(requestNamed('retry.png', 1)).toBeDefined());
    await waitFor(() => expect(isNoWorkspaceSaveBatchActive()).toBe(true));
    await act(async () => {
      await requestNamed('retry.png', 1).fail(400, { message: 'Still failing' });
      await retryPromise;
    });

    await waitFor(() =>
      expect(isNoWorkspaceSaveBatchActive()).toBe(false)
    );
  });

  it('releases the deferral and routes when a single-file retry answers NO_WORKSPACE', async () => {
    const originalLocation = window.location;
    const fakeLocation = { pathname: '/posts/post', href: '' };
    Object.defineProperty(window, 'location', {
      value: fakeLocation,
      writable: true,
      configurable: true,
    });
    try {
      const { uppy } = setup({
        validateBeforeAdd: true,
        preserveFilesOnError: true,
      });
      const id = uppy.addFile(makeFile('retry-lost.png', 'image/png'));
      await waitFor(() => expect(requestNamed('retry-lost.png')).toBeDefined());
      await act(async () => {
        await requestNamed('retry-lost.png').fail(400, {
          message: 'Temporary failure',
        });
      });
      await waitFor(() => expect(isNoWorkspaceSaveBatchActive()).toBe(false));

      let retryPromise: Promise<unknown> | undefined;
      act(() => {
        retryPromise = uppy.retryUpload(id);
      });
      await waitFor(() => expect(requestNamed('retry-lost.png', 1)).toBeDefined());
      await waitFor(() => expect(isNoWorkspaceSaveBatchActive()).toBe(true));
      await act(async () => {
        await requestNamed('retry-lost.png', 1).fail(403, {
          error: 'NO_WORKSPACE',
          message: 'Your workspace is no longer available',
        });
        await retryPromise;
      });

      await waitFor(() => expect(isNoWorkspaceSaveBatchActive()).toBe(false));
      await waitFor(() => expect(fakeLocation.href).toBe('/no-workspace'));
    } finally {
      Object.defineProperty(window, 'location', {
        value: originalLocation,
        writable: true,
        configurable: true,
      });
    }
  });

  it('releases the NO_WORKSPACE deferral after a single-file retry succeeds', async () => {
    const { uppy, onUploadSuccess } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
    });
    const id = uppy.addFile(makeFile('retry.png', 'image/png'));
    await waitFor(() => expect(requestNamed('retry.png')).toBeDefined());
    await act(async () => {
      await requestNamed('retry.png').fail(400, { message: 'Temporary failure' });
    });
    await waitFor(() =>
      expect(isNoWorkspaceSaveBatchActive()).toBe(false)
    );

    let retryPromise: Promise<unknown> | undefined;
    act(() => {
      retryPromise = uppy.retryUpload(id);
    });
    await waitFor(() => expect(requestNamed('retry.png', 1)).toBeDefined());
    await waitFor(() => expect(isNoWorkspaceSaveBatchActive()).toBe(true));
    await act(async () => {
      await requestNamed('retry.png', 1).succeed(savedFile('saved-2', 'retry.png'));
      await retryPromise;
    });

    await waitFor(() =>
      expect(isNoWorkspaceSaveBatchActive()).toBe(false)
    );
    expect(onUploadSuccess).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'saved-2' }),
    ]);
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

  it('keeps a failed retry retained while still delivering the new batch', async () => {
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
    await waitFor(() => expect(onFileUploadError).toHaveBeenCalledTimes(1));

    uppy.addFile(makeFile('next.png', 'image/png'));
    await waitFor(() => expect(requestNamed('retried.png', 1)).toBeDefined());
    await act(async () => {
      await requestNamed('retried.png', 1).fail(400, { message: 'Still failing' });
    });
    await waitFor(() => expect(onFileUploadError).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(requestNamed('next.png')).toBeDefined());
    await act(async () => {
      await requestNamed('next.png').succeed(savedFile('saved-next', 'next.png'));
    });

    await waitFor(() => expect(onUploadSuccess).toHaveBeenCalled());
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'saved-next' }),
    ]);
    expect(uppy.getFile(retriedId).error).toBe('Still failing');
    expect(uppy.getFiles()).toHaveLength(1);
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
    await waitFor(() => expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String)));

    act(() => uppy.removeFile(id));
    expect(uppy.getState().files[id]).toBeUndefined();
    expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String));
  });

  it('surfaces a failed upload after the host disappears instead of dropping it', async () => {
    const { uppy, onFileUploadError, rerender } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
      active: true,
    });
    const id = uppy.addFile(makeFile('rejected.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    // The media picker stays mounted while closed (`active` false), and the
    // Files page can unmount entirely; either way its callback is gone.
    rerender({
      folderId: null,
      active: false,
      validateBeforeAdd: true,
      preserveFilesOnError: true,
    });
    await act(async () => {
      await FakeXMLHttpRequest.requests[0].fail(400, { message: 'Upload rejected' });
    });

    expect(onFileUploadError).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith('Upload rejected', 'warning');
    expect(uppy.getFile(id).error).toBe('Upload rejected');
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

  it('sends a stable per-file saveAttemptKey on local uploads across retries', async () => {
    const { uppy } = setup({ validateBeforeAdd: true, preserveFilesOnError: true });
    uppy.addFile(makeFile('first.png', 'image/png'));
    uppy.addFile(makeFile('second.png', 'image/png'));
    await waitFor(() => {
      expect(requestNamed('first.png')).toBeDefined();
      expect(requestNamed('second.png')).toBeDefined();
    });

    const firstKey = requestNamed('first.png').body?.get('saveAttemptKey');
    const secondKey = requestNamed('second.png').body?.get('saveAttemptKey');
    expect(typeof firstKey).toBe('string');
    expect(String(firstKey)).toMatch(/^[A-Za-z0-9._:-]+$/);
    expect(secondKey).toEqual(expect.any(String));
    expect(secondKey).not.toBe(firstKey);

    await act(async () => {
      requestNamed('first.png').networkFail();
    });
    await waitFor(() => expect(requestNamed('first.png', 1)).toBeDefined());
    expect(requestNamed('first.png', 1).body?.get('saveAttemptKey')).toBe(firstKey);
  });

  it('aborts an in-flight upload on unmount so a late failure cannot surface', async () => {
    const { uppy, onFileUploadError, unmount } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
    });
    uppy.addFile(makeFile('late.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    unmount();
    expect(FakeXMLHttpRequest.requests[0].aborted).toBe(true);

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].fail(400, { message: 'Storage is full' });
    });

    expect(mockToast).not.toHaveBeenCalled();
    expect(onFileUploadError).not.toHaveBeenCalled();
  });

  it('removes only the failed file and unlocks by default', async () => {
    const { uppy } = setup({ validateBeforeAdd: true });
    uppy.addFile(makeFile('first.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].fail(400, { message: 'Upload rejected' });
    });
    await waitFor(() => expect(uppy.getFiles()).toHaveLength(0));
    await waitFor(() => expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String)));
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

  it('delivers a saved sibling and reports a partial batch with a persistent Files notice', async () => {
    const { uppy, onUploadSuccess } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
      notifySavedFilesOnPartialFailure: true,
      removeFailedFilesOnComplete: true,
    });
    uppy.addFile(makeFile('kept.png', 'image/png'));
    const failedId = uppy.addFile(makeFile('broken.png', 'image/png'));
    await waitFor(() => {
      expect(requestNamed('kept.png')).toBeDefined();
      expect(requestNamed('broken.png')).toBeDefined();
    });

    await act(async () => {
      await requestNamed('broken.png').fail(400, { message: 'Upload rejected' });
      await requestNamed('kept.png').succeed(savedFile('saved-kept', 'kept.png'));
    });

    // The saved sibling still reaches the composer.
    await waitFor(() =>
      expect(onUploadSuccess).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'saved-kept' }),
      ])
    );
    // The failed file is dropped once the batch settles so a later add cannot
    // silently retry it, and the saved row stays reachable in Files after the
    // composer is gone.
    expect(uppy.getFile(failedId)).toBeUndefined();
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Uploaded 1 file — Saved to Files · Upload failed',
        'warning',
        '/files',
        'Open in Files',
        true
      )
    );
    await waitFor(() => expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String)));
  });

  it('does not silently re-upload a failed composer file on the next add', async () => {
    const { uppy, onUploadSuccess } = setup({
      preserveFilesOnError: true,
      notifySavedFilesOnPartialFailure: true,
      removeFailedFilesOnComplete: true,
    });
    const failedId = uppy.addFile(makeFile('broken.png', 'image/png'));
    await waitFor(() => expect(requestNamed('broken.png')).toBeDefined());
    await act(async () => {
      await requestNamed('broken.png').fail(400, { message: 'Upload rejected' });
    });

    // The settled batch drops the failed file instead of retaining it for an
    // invisible retry-all on the next add.
    await waitFor(() => expect(uppy.getFile(failedId)).toBeUndefined());
    await waitFor(() => expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String)));

    uppy.addFile(makeFile('next.png', 'image/png'));
    await waitFor(() => expect(requestNamed('next.png')).toBeDefined());
    await act(async () => {
      await requestNamed('next.png').succeed(savedFile('saved-next', 'next.png'));
    });

    await waitFor(() =>
      expect(onUploadSuccess).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'saved-next' }),
      ])
    );
    expect(requestNamed('broken.png', 1)).toBeUndefined();
  });

  it('releases the composer lock when a validation rejection leaves no files', async () => {
    const { uppy, onEnd } = setup({
      allowedFileTypes: 'image/*',
      preserveFilesOnError: true,
      notifySavedFilesOnPartialFailure: true,
      removeFailedFilesOnComplete: true,
    });

    // Per-file validation removes the rejected file before it can be
    // uploaded, and the empty run still releases the composer lock.
    uppy.addFile(makeFile('notes.txt', 'text/plain'));
    await waitFor(() => expect(uppy.getFiles()).toHaveLength(0));
    await waitFor(() => expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String)));
    expect(onEnd).toHaveBeenCalled();
  });

  it('does not add the Files notice for surfaces without the opt-in', async () => {
    const { uppy, onUploadSuccess } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
    });
    uppy.addFile(makeFile('kept.png', 'image/png'));
    uppy.addFile(makeFile('broken.png', 'image/png'));
    await waitFor(() => {
      expect(requestNamed('kept.png')).toBeDefined();
      expect(requestNamed('broken.png')).toBeDefined();
    });

    await act(async () => {
      await requestNamed('broken.png').fail(400, { message: 'Upload rejected' });
      await requestNamed('kept.png').succeed(savedFile('saved-kept', 'kept.png'));
    });

    await waitFor(() =>
      expect(onUploadSuccess).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'saved-kept' }),
      ])
    );
    // The media picker reports each file itself; do not leave a sticky global
    // notice behind for a surface the ticket does not cover.
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.stringContaining('Saved to Files'),
      'warning',
      '/files',
      'Open in Files',
      true
    );
  });

  it('does not throw when a completed entry carried no saved row', async () => {
    const { uppy, onUploadSuccess } = setup({
      validateBeforeAdd: true,
      preserveFilesOnError: true,
      notifySavedFilesOnPartialFailure: true,
    });

    await act(async () => {
      await uppy.emit('complete', {
        successful: [{ response: undefined }],
        failed: [],
      } as any);
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith('Upload failed', 'warning');
  });
  const completeTransloadit = (
    uppy: ReturnType<typeof setup>['uppy'],
    items: { name: string; order: number }[]
  ) =>
    act(() => {
      uppy.emit('complete', {
        successful: items.map(({ name, order }) => ({
          id: `file-${name}`,
          meta: { addedOrder: String(order) },
          response: { body: {} },
        })) as unknown as UppyFile<Record<string, unknown>, Record<string, never>>[],
        failed: [],
        transloadit: [
          {
            results: {
              encoded: items.map(({ name, order }) => ({
                url: `https://cdn.example.com/${name}`,
                name,
                user_meta: { addedOrder: order },
              })),
            },
          },
        ],
      });
    });

  it('does not announce a refused Transloadit save as a completed upload', async () => {
    mockVariables.transloadit = ['key', 'template'];
    const { uppy, onUploadSuccess, onUploadFinished, onFileUploadSuccess } = setup();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));
    mockFetch.mockImplementation((url: string) =>
      url === '/files/save-media'
        ? Promise.resolve({
            ok: false,
            status: 402,
            json: async () => ({ statusCode: 402, message: 'Payment required' }),
          })
        : Promise.resolve({ ok: true, json: async () => limits })
    );

    completeTransloadit(uppy, [{ name: 'refused.png', order: 0 }]);

    await waitFor(() =>
      expect(onUploadFinished).toHaveBeenCalledWith(
        [],
        [
          {
            name: 'refused.png',
            message: 'Could not save the uploaded media "refused.png".',
          },
        ]
      )
    );
    expect(mockToast).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
  });

  it('only completes the Transloadit files that were actually saved', async () => {
    mockVariables.transloadit = ['key', 'template'];
    const { uppy, onUploadSuccess, onUploadFinished, onFileUploadSuccess } = setup();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));
    mockFetch.mockImplementation((url: string, options?: { body?: string }) => {
      if (url !== '/files/save-media') {
        return Promise.resolve({ ok: true, json: async () => limits });
      }
      const { name } = JSON.parse(options?.body ?? '{}');
      return name === 'refused.png'
        ? Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({ message: 'Storage unavailable' }),
          })
        : Promise.resolve({
            ok: true,
            json: async () => savedFile('saved-1', name),
          });
    });

    completeTransloadit(uppy, [
      { name: 'refused.png', order: 0 },
      { name: 'kept.png', order: 1 },
    ]);

    await waitFor(() => expect(onUploadFinished).toHaveBeenCalledTimes(1));
    expect(onUploadFinished).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'saved-1', name: 'kept.png' })],
      [
        {
          name: 'refused.png',
          message: 'Could not save the uploaded media "refused.png".',
        },
      ]
    );
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'saved-1', name: 'kept.png' })
    );
    // The host owns failure messaging when it takes the combined completion.
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('falls back to a warning toast when no combined completion handler is supplied', async () => {
    mockVariables.transloadit = ['key', 'template'];
    const { uppy, onUploadSuccess, onUploadFinished } = setup({
      onUploadFinished: undefined,
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/limits'));
    mockFetch.mockImplementation((url: string) =>
      url === '/files/save-media'
        ? Promise.resolve({
            ok: false,
            status: 402,
            json: async () => ({ statusCode: 402, message: 'Payment required' }),
          })
        : Promise.resolve({ ok: true, json: async () => limits })
    );

    completeTransloadit(uppy, [{ name: 'refused.png', order: 0 }]);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Could not save the uploaded media "refused.png".',
        'warning'
      )
    );
    expect(onUploadFinished).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
  });
});

const transloaditComplete = (names: string[]) => ({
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

const emitTransloaditComplete = async (uppy: unknown, names: string[]) => {
  await act(async () => {
    (uppy as { emit: (event: string, payload: unknown) => void }).emit(
      'complete',
      transloaditComplete(names)
    );
    // Let the completion handler's save-media promises settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const serveSaveMedia = (
  handler: (name: string) => Promise<Record<string, unknown>>
) => {
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') {
      return { ok: true, json: async () => limits };
    }
    const { name } = JSON.parse(String(init?.body ?? '{}'));
    return handler(name);
  });
};

const okSave = async (name: string) => ({
  ok: true,
  status: 200,
  json: async () => savedFile(`saved-${name}`, name),
});

describe('useUppyUploader save-media request failures', () => {
  beforeEach(() => {
    mockVariables.transloadit = ['transloadit-key', 'transloadit-template'];
  });

  it('never treats a non-2xx JSON refusal as a saved file', async () => {
    const refusalJson = vi.fn(async () => ({
      statusCode: 402,
      message: 'Quota exceeded',
    }));
    serveSaveMedia(async () => ({
      ok: false,
      status: 402,
      json: refusalJson,
    }));

    const { uppy, onUploadSuccess, onFileUploadSuccess, onUploadFinished, onEnd } =
      setup();
    await emitTransloaditComplete(uppy, ['a.png']);

    expect(refusalJson).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalled();
    expect(onUploadFinished).toHaveBeenCalledWith(
      [],
      [expect.objectContaining({ name: 'a.png' })]
    );
    expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String));
  });

  it('keeps saving the batch when one save request rejects', async () => {
    serveSaveMedia(async (name) => {
      if (name === 'b.png') {
        throw new TypeError('Failed to fetch');
      }
      return okSave(name);
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess, onUploadFinished, onEnd } =
      setup();
    await emitTransloaditComplete(uppy, ['a.png', 'b.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadFinished).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'saved-a.png' })],
      [expect.objectContaining({ name: 'b.png' })]
    );
    expect(onEnd).toHaveBeenCalled();
    expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String));
  });

  it('treats an unreadable success body as a refused save', async () => {
    serveSaveMedia(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    }));

    const { uppy, onUploadSuccess, onFileUploadSuccess, onUploadFinished, onEnd } =
      setup();
    await emitTransloaditComplete(uppy, ['a.png']);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalled();
    // Integration reports an unreadable success body as unconfirmed through
    // the combined completion callback.
    expect(onUploadFinished).toHaveBeenCalledWith(
      [],
      [expect.objectContaining({ name: 'a.png' })]
    );
    expect(mockReleaseLock).toHaveBeenLastCalledWith(expect.any(String));
  });
});


describe('useUppyUploader async host callback delivery', () => {
  it('notifies with a Files link when the local per-file host callback rejects asynchronously', async () => {
    const { uppy, onFileUploadSuccess } = setup({ validateBeforeAdd: true });
    onFileUploadSuccess.mockRejectedValueOnce(new Error('host rejected the file'));
    uppy.addFile(makeFile('mounted.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].succeed(savedFile('saved-mounted', 'mounted.png'));
    });

    await waitFor(() => expect(onFileUploadSuccess).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Saved to Files: mounted.png',
        'warning',
        '/files',
        'Open in Files'
      )
    );
  });

  it('notifies with a Files link when the mounted host rejects asynchronously', async () => {
    const { uppy, onUploadSuccess } = setup({ validateBeforeAdd: true });
    onUploadSuccess.mockRejectedValueOnce(new Error('host rejected the batch'));
    uppy.addFile(makeFile('mounted.png', 'image/png'));
    await waitFor(() => expect(FakeXMLHttpRequest.requests).toHaveLength(1));

    await act(async () => {
      await FakeXMLHttpRequest.requests[0].succeed(savedFile('saved-mounted', 'mounted.png'));
    });

    await waitFor(() => expect(onUploadSuccess).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Saved to Files: mounted.png',
        'warning',
        '/files',
        'Open in Files'
      )
    );
  });
});
