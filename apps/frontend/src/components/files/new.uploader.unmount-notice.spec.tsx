import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A batch can outlive the Files page or media picker. The Uppy instance still
// saves its rows, so the completion has to name the destination even though
// the component that started it is gone.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as any,
  transloadit: [] as string[],
  folderId: null as string | null,
  folderName: null as string | null,
  folderHref: null as string | null,
  toasts: [] as any[][],
  cancelCalls: 0,
  destroyCalls: 0,
  errorGate: null as Promise<void> | null,
  errorMessage: 'Upload failed',
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    counter = 0;

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}
    use() {}
    once() {}
    setOptions() {}
    setFileMeta() {}
    setFileState() {}
    setState() {}
    log() {}
    info() {}
    iteratePlugins(): never[] {
      return [];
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

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] as never[] };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id };
      this.files[id] = stored;
      this.emit('file-added', stored);
      return id;
    }

    removeFile(id: string) {
      delete this.files[id];
    }

    clear() {
      this.files = {};
    }

    cancelAll() {
      h.cancelCalls += 1;
      this.files = {};
    }

    destroy() {
      h.destroyCalls += 1;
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
vi.mock('@uppy/react', () => ({ Dashboard: (): null => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: h.transloadit,
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({
    show: (...args: any[]) => {
      h.toasts.push(args);
    },
  }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce(
          (text, [key, value]) => text.replace(`{{${key}}}`, String(value)),
          fallback
        )
      : fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock(
  '@postmill-ai/frontend/components/media-tools/designer/read-error-message',
  () => ({
    readErrorMessage: async () => {
      if (h.errorGate) await h.errorGate;
      return h.errorMessage;
    },
  })
);
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: (): undefined => undefined,
      releaseLock: (): undefined => undefined,
    }),
}));

import { useUppyUploader, type UploadedFile } from './new.uploader';

const limits = {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 50 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
};

const response = (body: unknown) => ({
  ok: true,
  json: async () => body,
});

const rendered = (
  active = true,
  cancelOnUnmount?: boolean,
  onUploadFinished?: (...args: any[]) => any,
  options: {
    onLateSavedMedia?: (files: UploadedFile[]) => void;
    preserveFilesOnError?: boolean;
    removeFailedFilesOnComplete?: boolean;
  } = {}
) => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onFileUploadError = vi.fn();
  const onLateSavedMedia = options.onLateSavedMedia;
  type HostProps = {
    active: boolean;
    folderId: string | null;
    folderName: string | null;
    folderHref: string | null;
  };
  let hostProps: HostProps = {
    active,
    folderId: h.folderId,
    folderName: h.folderName,
    folderHref: h.folderHref,
  };
  const hook = renderHook(
    (props: HostProps) =>
      useUppyUploader({
        onUploadSuccess,
        ...(onLateSavedMedia ? { onLateSavedMedia } : {}),
        ...(onUploadFinished ? { onUploadFinished } : {}),
        onFileUploadSuccess,
        onFileUploadError,
        onStart: vi.fn(),
        onEnd: vi.fn(),
        allowedFileTypes: 'image/*',
        folderId: props.folderId,
        folderName: props.folderName,
        folderHref: props.folderHref,
        active: props.active,
        ...(cancelOnUnmount === undefined ? {} : { cancelOnUnmount }),
        ...(options.preserveFilesOnError === undefined
          ? {}
          : { preserveFilesOnError: options.preserveFilesOnError }),
        ...(options.removeFailedFilesOnComplete === undefined
          ? {}
          : {
              removeFailedFilesOnComplete: options.removeFailedFilesOnComplete,
            }),
      }),
    { initialProps: hostProps }
  );
  return {
    ...hook,
    rerender: (next: Partial<HostProps>) => {
      hostProps = { ...hostProps, ...next };
      return hook.rerender(hostProps);
    },
    uppy: h.instances[h.instances.length - 1],
    onUploadSuccess,
    onLateSavedMedia,
    onFileUploadSuccess,
    onFileUploadError,
  };
};

const queue = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile({ name, size: 10, type: 'image/png' });
  });
  return id;
};

const localComplete = (id: string, name: string, folderId: string | null) => ({
  successful: [
    {
      id,
      meta: { addedOrder: '0' },
      response: {
        body: { id: `media-${name}`, name, folderId },
      },
    },
  ],
  failed: [] as never[],
});

const mixedComplete = (
  id: string,
  name: string,
  folderId: string | null,
  failedId: string,
  failedName: string
) => ({
  successful: localComplete(id, name, folderId).successful,
  failed: [
    {
      id: failedId,
      name: failedName,
      type: 'image/png',
      meta: { addedOrder: '1' },
      error: 'Storage is full',
    },
  ],
});

const transloaditComplete = (id: string, name: string) => ({
  successful: [
    {
      id,
      meta: { addedOrder: '0' },
      response: { body: { Location: `https://cdn.test/${name}` } },
    },
  ],
  failed: [] as never[],
  transloadit: [
    {
      results: {
        optimized: [
          {
            url: `https://cdn.test/${name}`,
            name,
            user_meta: { addedOrder: '0' },
          },
        ],
      },
    },
  ],
});

beforeEach(() => {
  h.instances = [];
  h.transloadit = [];
  h.folderId = null;
  h.folderName = null;
  h.folderHref = null;
  h.toasts = [];
  h.cancelCalls = 0;
  h.destroyCalls = 0;
  h.errorGate = null;
  h.errorMessage = 'Upload failed';
  h.fetch = vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') return Promise.resolve(response(limits));
    if (url === '/files/save-media') {
      const body = JSON.parse(init?.body ?? '{}');
      return Promise.resolve(
        response({
          id: `media-${body.name}`,
          name: body.name,
          path: `/uploads/${body.name}`,
          folderId: h.folderId,
        })
      );
    }
    return Promise.resolve(response({}));
  });
});

afterEach(cleanup);

describe('useUppyUploader when its host unmounts mid-batch', () => {
  it('hands a completed batch to a mounted host without a notice', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets';
    h.folderHref = '/files/Brand%20assets';
    const { uppy, onUploadSuccess } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', 'folder-1'));
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toasts).toHaveLength(0);
  });

  it('treats a closed picker as gone even though its component stays mounted', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets / Logos';
    h.folderHref = '/files/Brand%20assets/Logos';
    const { uppy, onUploadSuccess, rerender } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({ active: false });

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', 'folder-1'));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      [
        'The upload finished after this page closed. Your files were saved to “Brand assets / Logos”.',
        'success',
        '/files/Brand%20assets/Logos',
        'Open folder',
        true,
      ],
    ]);
  });

  it('forwards a closed picker local save to onLateSavedMedia', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets / Logos';
    h.folderHref = '/files/Brand%20assets/Logos';
    const onLateSavedMedia = vi.fn();
    const { uppy, onUploadSuccess, rerender } = rendered(
      true,
      undefined,
      undefined,
      { onLateSavedMedia }
    );
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({ active: false });

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', 'folder-1'));
    });

    expect(onLateSavedMedia).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png', folderId: 'folder-1' }),
    ]);
    expect(onUploadSuccess).not.toHaveBeenCalled();
  });

  it('reports unsaved files when a closed picker batch finishes mixed', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets / Logos';
    h.folderHref = '/files/Brand%20assets/Logos';
    const { uppy, onUploadSuccess, rerender } = rendered();
    await act(async () => {});

    const savedId = queue(uppy, 'a.png');
    const failedId = queue(uppy, 'b.png');
    // The media picker stays mounted while closed; `active: false` is what tells
    // the uploader that the surface is gone.
    rerender({ active: false });

    await act(async () => {
      await uppy.emit(
        'complete',
        mixedComplete(savedId, 'a.png', 'folder-1', failedId, 'b.png')
      );
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      [
        'The upload finished after this page closed. Your files were saved to “Brand assets / Logos”. Unsaved files: 1 (b.png).',
        'warning',
        '/files/Brand%20assets/Logos',
        'Open folder',
        true,
      ],
    ]);
  });

  it('names the folder in a sticky notice when the host surface is closed', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets / Logos';
    h.folderHref = '/files/Brand%20assets/Logos';
    // Uploads cancel on unmount by default; a closed picker stays mounted with
    // `active: false`, which is the late completion that still saves.
    const { uppy, onUploadSuccess, rerender } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({ active: false });

    // Files-page uploads keep running so their completion can record where
    // the rows landed instead of aborting the request.
    expect(h.cancelCalls).toBe(0);
    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', 'folder-1'));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      [
        'The upload finished after this page closed. Your files were saved to “Brand assets / Logos”.',
        'success',
        '/files/Brand%20assets/Logos',
        'Open folder',
        true,
      ],
    ]);
  });

  it('names All files when the saved row landed at the root', async () => {
    const { uppy, rerender } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({ active: false });

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', null));
    });

    expect(h.toasts).toEqual([
      [
        'The upload finished after this page closed. Your files were saved to “All files”.',
        'success',
        '/files',
        'Open folder',
        true,
      ],
    ]);
  });

  it('covers the Transloadit save path without calling stale per-file callbacks', async () => {
    h.transloadit = ['transloadit-key'];
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets';
    h.folderHref = '/files/Brand%20assets';
    const onLateSavedMedia = vi.fn();
    const { uppy, onUploadSuccess, onFileUploadSuccess, rerender } = rendered(
      true,
      undefined,
      undefined,
      { onLateSavedMedia }
    );
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({ active: false });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(id, 'a.png'));
    });

    expect(h.fetch).toHaveBeenCalledWith('/files/save-media', expect.anything());
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onLateSavedMedia).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png', folderId: 'folder-1' }),
    ]);
    expect(h.toasts).toEqual([
      [
        'The upload finished after this page closed. Your files were saved to “Brand assets”.',
        'success',
        '/files/Brand%20assets',
        'Open folder',
        true,
      ],
    ]);
  });

  it('reports refused save-media rows in the late destination notice', async () => {
    h.transloadit = ['transloadit-key'];
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets / Logos';
    h.folderHref = '/files/Brand%20assets/Logos';
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return Promise.resolve(response(limits));
      if (url === '/files/save-media') {
        const body = JSON.parse(init?.body ?? '{}');
        if (body.name === 'bad.png') {
          return Promise.resolve({ ok: false, json: async () => ({ message: 'Quota exceeded' }) });
        }
        return Promise.resolve(
          response({
            id: `media-${body.name}`,
            name: body.name,
            path: `/uploads/${body.name}`,
            folderId: h.folderId,
          })
        );
      }
      return Promise.resolve(response({}));
    });
    const { uppy, unmount } = rendered(true, false);
    await act(async () => {});

    const goodId = queue(uppy, 'good.png');
    const badId = queue(uppy, 'bad.png');
    unmount();

    await act(async () => {
      await uppy.emit('complete', {
        successful: [
          {
            id: goodId,
            meta: { addedOrder: '0' },
            response: { body: { Location: 'https://cdn.test/good.png' } },
          },
          {
            id: badId,
            meta: { addedOrder: '1' },
            response: { body: { Location: 'https://cdn.test/bad.png' } },
          },
        ],
        failed: [],
        transloadit: [
          {
            results: {
              optimized: [
                {
                  url: 'https://cdn.test/good.png',
                  name: 'good.png',
                  user_meta: { addedOrder: '0' },
                },
                {
                  url: 'https://cdn.test/bad.png',
                  name: 'bad.png',
                  user_meta: { addedOrder: '1' },
                },
              ],
            },
          },
        ],
      });
    });

    expect(h.toasts).toContainEqual([
      'The upload finished after this page closed. Your files were saved to “Brand assets / Logos”. Unsaved files: 1 (bad.png).',
      'warning',
      '/files/Brand%20assets/Logos',
      'Open folder',
      true,
    ]);
  });

  it('stays quiet when every save was refused (no saved row id)', async () => {
    const { uppy, onUploadSuccess, unmount } = rendered(true, false);
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    unmount();

    await act(async () => {
      await uppy.emit('complete', {
        successful: [
          {
            id,
            meta: { addedOrder: '0' },
            response: { body: { error: 'Quota exceeded' } },
          },
        ],
        failed: [],
      });
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toHaveLength(0);
  });

  it('destroys an idle detached uploader when its host unmounts', async () => {
    const { unmount } = rendered(true, false);
    await act(async () => {});

    unmount();

    expect(h.cancelCalls).toBe(0);
    expect(h.destroyCalls).toBe(1);
  });

  it('keeps a detached uploader until its batch settles, then destroys it once', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets';
    h.folderHref = '/files/Brand%20assets';
    const onLateSavedMedia = vi.fn();
    const { uppy, onUploadSuccess, unmount } = rendered(
      true,
      false,
      undefined,
      { onLateSavedMedia }
    );
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    unmount();

    // The queued batch still has to persist and report its late save.
    expect(h.destroyCalls).toBe(0);

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', 'folder-1'));
    });

    expect(h.destroyCalls).toBe(1);
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onLateSavedMedia).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png', folderId: 'folder-1' }),
    ]);
    expect(h.toasts).toEqual([
      [
        'The upload finished after this page closed. Your files were saved to “Brand assets”.',
        'success',
        '/files/Brand%20assets',
        'Open folder',
        true,
      ],
    ]);
  });

  it('shows a detached upload failure before destroying the instance', async () => {
    const { uppy, unmount } = rendered(true, false);
    await act(async () => {});

    let releaseError!: () => void;
    h.errorGate = new Promise<void>((resolve) => {
      releaseError = resolve;
    });
    h.errorMessage = 'Storage is full';

    const id = queue(uppy, 'a.png');
    unmount();
    expect(h.destroyCalls).toBe(0);

    let errorPromise!: Promise<any>;
    await act(async () => {
      uppy.files[id].error = 'Upload failed';
      errorPromise = uppy.emit(
        'upload-error',
        uppy.files[id],
        new Error('Upload failed'),
        {
          status: 500,
          responseText: JSON.stringify({ message: 'Storage is full' }),
        }
      );
      // The async upload-error handler is awaiting the server message now;
      // `complete` can settle the batch before that read resumes.
      await Promise.resolve();
      await uppy.emit('complete', {
        successful: [],
        failed: [uppy.files[id]],
      });
    });

    // The batch has settled, but the failure has not been reported yet, so
    // the detached instance must stay alive for the pending error handler.
    expect(h.destroyCalls).toBe(0);

    await act(async () => {
      releaseError();
      await errorPromise;
      await Promise.resolve();
    });

    expect(h.toasts).toEqual([['Storage is full', 'warning']]);
    expect(h.destroyCalls).toBe(1);
  });

  it('destroys a cancel-on-unmount detached uploader after its complete report', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets';
    h.folderHref = '/files/Brand%20assets';
    const onLateSavedMedia = vi.fn();
    const { uppy, unmount } = rendered(true, true, undefined, {
      onLateSavedMedia,
    });
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    unmount();
    expect(h.destroyCalls).toBe(0);

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', 'folder-1'));
    });

    expect(onLateSavedMedia).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png', folderId: 'folder-1' }),
    ]);
    expect(h.destroyCalls).toBe(1);
  });

  it('shows a detached upload failure before destroying Uppy when complete races the error report', async () => {
    const onLateSavedMedia = vi.fn();
    const { uppy, unmount, onFileUploadError } = rendered(
      true,
      true,
      undefined,
      {
        onLateSavedMedia,
        preserveFilesOnError: true,
        removeFailedFilesOnComplete: true,
      }
    );
    await act(async () => {});

    let releaseError!: () => void;
    h.errorGate = new Promise<void>((resolve) => {
      releaseError = resolve;
    });
    h.errorMessage = 'Storage is full';

    const id = queue(uppy, 'a.png');
    unmount();
    expect(h.cancelCalls).toBe(0);

    let errorPromise!: Promise<any>;
    await act(async () => {
      uppy.files[id].error = 'Upload failed';
      errorPromise = uppy.emit(
        'upload-error',
        uppy.files[id],
        new Error('Upload failed'),
        {
          status: 500,
          responseText: JSON.stringify({ message: 'Storage is full' }),
        }
      );
      // The async upload-error handler is still awaiting the server message.
      await Promise.resolve();
      await uppy.emit('complete', {
        successful: [],
        failed: [uppy.files[id]],
      });
    });

    // The disposed complete path must not destroy Uppy while the failure
    // report is pending, or its early files check would drop the notice.
    expect(h.destroyCalls).toBe(0);

    await act(async () => {
      releaseError();
      await errorPromise;
      await Promise.resolve();
    });

    expect(h.toasts).toEqual([['Storage is full', 'warning']]);
    expect(onFileUploadError).not.toHaveBeenCalled();
    expect(h.destroyCalls).toBe(1);
  });
});

describe('useUppyUploader when the open folder changes mid-batch', () => {
  it('shows the sticky destination notice when the saved rows landed off-screen', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets';
    h.folderHref = '/files/Brand%20assets';
    const onLateSavedMedia = vi.fn();
    const { uppy, onUploadSuccess, rerender } = rendered(
      true,
      undefined,
      undefined,
      { onLateSavedMedia }
    );
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({
      folderId: 'folder-2',
      folderName: 'Campaigns',
      folderHref: '/files/Campaigns',
    });

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', 'folder-1'));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onLateSavedMedia).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png', folderId: 'folder-1' }),
    ]);
    expect(h.toasts).toEqual([
      [
        'The upload finished after this page closed. Your files were saved to “Brand assets”.',
        'success',
        '/files/Brand%20assets',
        'Open folder',
        true,
      ],
    ]);
  });

  it('names All files when the off-screen rows landed at the root', async () => {
    const { uppy, onUploadSuccess, rerender } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({
      folderId: 'folder-2',
      folderName: 'Campaigns',
      folderHref: '/files/Campaigns',
    });

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png', null));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      [
        'The upload finished after this page closed. Your files were saved to “All files”.',
        'success',
        '/files',
        'Open folder',
        true,
      ],
    ]);
  });

  it('delivers normally when the saved rows match the new folder', async () => {
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets';
    h.folderHref = '/files/Brand%20assets';
    const { uppy, onUploadSuccess, rerender } = rendered();
    await act(async () => {});

    rerender({
      folderId: 'folder-2',
      folderName: 'Campaigns',
      folderHref: '/files/Campaigns',
    });
    const id = queue(uppy, 'b.png');

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'b.png', 'folder-2'));
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-b.png' }),
    ]);
    expect(h.toasts).toHaveLength(0);
  });

  it('uses the add-time folder notice for a Transloadit save after switching folders', async () => {
    h.transloadit = ['transloadit-key'];
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets / Logos';
    h.folderHref = '/files/Brand%20assets/Logos';
    const { uppy, onUploadSuccess, rerender } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({
      folderId: 'folder-2',
      folderName: 'Campaigns',
      folderHref: '/files/Campaigns',
    });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(id, 'a.png'));
    });

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toContainEqual([
      'The upload finished after this page closed. Your files were saved to “Brand assets / Logos”.',
      'success',
      '/files/Brand%20assets/Logos',
      'Open folder',
      true,
    ]);
  });

  it('shows the destination notice instead of combined completion when the folder changed', async () => {
    h.transloadit = ['transloadit-key'];
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets / Logos';
    h.folderHref = '/files/Brand%20assets/Logos';
    const onUploadFinished = vi.fn();
    const { uppy, onUploadSuccess, rerender } = rendered(
      true,
      undefined,
      onUploadFinished
    );
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    rerender({
      folderId: 'folder-2',
      folderName: 'Campaigns',
      folderHref: '/files/Campaigns',
    });

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(id, 'a.png'));
    });

    expect(onUploadFinished).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toContainEqual([
      'The upload finished after this page closed. Your files were saved to “Brand assets / Logos”.',
      'success',
      '/files/Brand%20assets/Logos',
      'Open folder',
      true,
    ]);
  });

  it('delivers combined completion to a host still viewing the add-time folder', async () => {
    h.transloadit = ['transloadit-key'];
    h.folderId = 'folder-1';
    h.folderName = 'Brand assets / Logos';
    h.folderHref = '/files/Brand%20assets/Logos';
    const onUploadFinished = vi.fn();
    const { uppy } = rendered(true, undefined, onUploadFinished);
    await act(async () => {});

    const id = queue(uppy, 'a.png');

    await act(async () => {
      await uppy.emit('complete', transloaditComplete(id, 'a.png'));
    });

    expect(onUploadFinished).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'media-a.png' })],
      []
    );
    expect(h.toasts).toHaveLength(0);
  });
});
