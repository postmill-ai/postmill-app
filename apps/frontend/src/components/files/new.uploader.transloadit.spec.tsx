import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  toast: vi.fn(),
  locked: false,
  limits: {} as any,
  /** num_expected_upload_files of every POST to the Transloadit /assemblies endpoint. */
  assemblies: [] as string[],
  /** Fails the (unexpected) zero-file assembly request, if one was made. */
  failEmptyAssembly: null as null | (() => void),
  /** Number of upcoming assembly-create requests to reject. */
  failAssemblies: 0,
}));

// Keep the real @uppy/core and @uppy/transloadit plugins in this spec; only the
// byte transport (tus) and the Transloadit service client (fetch) are stubbed.
vi.mock('@uppy/tus', () => ({
  default: class FakeTus {
    id = 'Tus';
    type = 'uploader';
    uppy: any;

    constructor(uppy: any, opts: any) {
      this.uppy = uppy;
      this.id = opts?.id ?? 'Tus';
    }

    install() {
      this.uppy.addUploader(async (fileIDs: string[]) => {
        const file = this.uppy.getFile(fileIDs[0]);
        const assembly = file?.transloadit?.assembly;
        if (assembly) {
          this.uppy.emit('transloadit:complete', { assembly_id: assembly });
        }
      });
    }
  },
}));

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {
    prepareUpload() {}
  },
}));
vi.mock('@uppy/react', () => ({ Dashboard: (): null => null }));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: ['test-key', 'test-template'],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, vars?: Record<string, unknown>) =>
    Object.entries(vars ?? {}).reduce(
      (text, [name, value]) => text.split(`{{${name}}}`).join(String(value)),
      fallback || key,
    ),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(async () => ({ json: async () => h.limits })),
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: () => {
        h.locked = true;
      },
      releaseLock: () => {
        h.locked = false;
      },
    }),
}));

import { useUppyUploader } from './new.uploader';

const MB = 1024 * 1024;

const descriptor = (name: string, type: string, size = 10) => ({
  name,
  type,
  data: new Blob([new Uint8Array(size)], { type }),
});

const renderUploader = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const { result } = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
      ...props,
    }),
  );
  return { uppy: result.current as any, onUploadSuccess, onStart, onEnd };
};

const settle = async () => {
  await act(async () => {
    // Let the mocked /files/limits read resolve and Uppy's 4ms autoProceed timer
    // fire, plus any promise continuations it schedules.
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
};

beforeEach(() => {
  h.toast.mockReset();
  h.locked = false;
  h.assemblies = [];
  h.failEmptyAssembly = null;
  h.failAssemblies = 0;
  h.limits = {
    maxBytes: 1024 * MB,
    image: { maxBytes: 10 * MB },
    video: { maxBytes: 1024 * MB },
    audio: { maxBytes: 50 * MB },
    document: { maxBytes: 50 * MB },
  };

  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (String(url).endsWith('/assemblies')) {
        const expected = String(
          (init?.body as FormData).get('num_expected_upload_files'),
        );
        h.assemblies.push(expected);
        if (expected === '0') {
          // Hold the zero-file assembly request open; the test fails it later.
          return new Promise((_, reject) => {
            h.failEmptyAssembly = () =>
              reject(new Error('assembly request failed'));
          });
        }
        if (h.failAssemblies > 0) {
          h.failAssemblies -= 1;
          return Promise.reject(new Error('assembly request failed'));
        }
        // Hold the real-assembly run open so the test can inspect the queue.
        return new Promise(() => {});
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useUppyUploader / Transloadit empty runs', () => {
  it('does not request an assembly when every selected file is rejected', async () => {
    const { uppy, onEnd } = renderUploader();
    await settle();

    await act(async () => {
      uppy.addFiles([descriptor('b.svg', 'image/svg+xml')]);
    });
    await settle();

    expect(h.toast).toHaveBeenCalledWith(
      expect.stringContaining('not allowed'),
      'warning',
    );
    // No zero-file run may reach the Transloadit preprocessor: it would POST an
    // assembly with num_expected_upload_files=0 and watch it to completion.
    expect(h.assemblies).toEqual([]);
    // Nothing is queued, so the caller's loading state is released.
    expect(onEnd).toHaveBeenCalled();
    expect(h.locked).toBe(false);
    expect(uppy.getFiles()).toEqual([]);
  });

  it('does not request an assembly when the only selected file is over its size limit', async () => {
    h.limits.image.maxBytes = MB;
    const { uppy, onEnd } = renderUploader();
    await settle();

    await act(async () => {
      uppy.addFiles([descriptor('b.png', 'image/png', 2 * MB)]);
    });
    await settle();

    expect(h.toast).toHaveBeenCalledWith(
      expect.stringContaining('the image limit is'),
      'warning',
    );
    expect(h.assemblies).toEqual([]);
    expect(onEnd).toHaveBeenCalled();
    expect(h.locked).toBe(false);
    expect(uppy.getFiles()).toEqual([]);
  });

  it('requests one assembly with only the allowed file when a batch mixes allowed and rejected files', async () => {
    const { uppy } = renderUploader();
    await settle();

    await act(async () => {
      uppy.addFiles([
        descriptor('a.png', 'image/png'),
        descriptor('b.svg', 'image/svg+xml'),
      ]);
    });
    await settle();

    expect(h.toast).toHaveBeenCalledWith(
      expect.stringContaining('not allowed'),
      'warning',
    );
    // The assembly must contain the allowed file only; the rejected file was
    // removed before the run reached the Transloadit preprocessor.
    expect(h.assemblies).toEqual(['1']);
    expect(h.locked).toBe(true);
    expect(uppy.getFiles().map((file: any) => file.name)).toEqual(['a.png']);
  });

  it('does not request a second assembly when a rejected file is added during assembly creation', async () => {
    const { uppy } = renderUploader();
    await settle();

    await act(async () => {
      uppy.addFiles([descriptor('a.png', 'image/png')]);
    });
    await settle();

    // The valid file's assembly request is still pending, so its run is in
    // flight but `progress.uploadStarted` is still null.
    expect(h.assemblies).toEqual(['1']);

    await act(async () => {
      uppy.addFiles([descriptor('b.svg', 'image/svg+xml')]);
    });
    await settle();

    expect(h.toast).toHaveBeenCalledWith(
      expect.stringContaining('not allowed'),
      'warning',
    );
    // The rejected file was removed on `file-added`; the only remaining queued
    // file already belongs to the in-flight run, so no second (zero-file)
    // assembly may be requested.
    expect(h.assemblies).toEqual(['1']);
    expect(uppy.getFiles().map((file: any) => file.name)).toEqual(['a.png']);
  });

  it('keeps a valid file queued during a failed empty assembly request', async () => {
    const { uppy } = renderUploader();
    await settle();

    await act(async () => {
      uppy.addFiles([descriptor('b.svg', 'image/svg+xml')]);
    });
    await settle();

    // A valid file is queued while the rejected-only selection has nothing to
    // upload, but before its own autoProceed timer fires.
    await act(async () => {
      uppy.addFiles([descriptor('a.png', 'image/png')]);
    });

    // If the rejected-only selection opened a zero-file assembly request, fail
    // it now. Its whole-run error handler must not clear the valid file.
    h.failEmptyAssembly?.();

    await settle();

    expect(uppy.getFiles().map((file: any) => file.name)).toEqual(['a.png']);
    expect(h.assemblies).toEqual(['1']);
  });

  it('drops a file whose assembly request fails so the next drop uploads normally', async () => {
    h.failAssemblies = 1;
    const { uppy, onEnd } = renderUploader({
      preserveFilesOnError: true,
      notifySavedFilesOnPartialFailure: true,
      removeFailedFilesOnComplete: true,
    });
    await settle();

    await act(async () => {
      uppy.addFiles([descriptor('a.png', 'image/png')]);
    });
    await settle();

    // The failed assembly never emits `complete`; the composer still hides
    // its queue and retry controls, so the failed file must leave Uppy.
    expect(h.assemblies).toEqual(['1']);
    expect(uppy.getFiles()).toEqual([]);
    expect(h.locked).toBe(false);
    expect(onEnd).toHaveBeenCalled();

    // Dropping the same file again must start a fresh upload instead of
    // colliding with the hidden failed entry in onBeforeFileAdded.
    await act(async () => {
      uppy.addFiles([descriptor('a.png', 'image/png')]);
    });
    await settle();

    expect(h.assemblies).toEqual(['1', '1']);
    expect(uppy.getFiles().map((file: any) => file.name)).toEqual(['a.png']);
    expect(h.locked).toBe(true);
  });
});
