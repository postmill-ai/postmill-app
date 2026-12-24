import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A batch can outlive its composer. These tests keep one fake Uppy instance so
// a Transloadit save batch can be in flight when the host hook unmounts — the
// situation the uploader has to handle without a live host.
const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  folderId: null as string | null,
  savedFolderId: null as string | null,
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  locked: false,
  lockOwners: new Set<string>(),
  toasts: [] as any[][],
  cancelAllCalls: 0,
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    state: Record<string, any> = {};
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

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    cancelAll() {
      h.cancelAllCalls += 1;
    }
    setFileState(id: string, patch: Record<string, any>) {
      if (this.files[id]) this.files[id] = { ...this.files[id], ...patch };
    }
    setState(patch: Record<string, any>) {
      this.state = { ...this.state, ...patch };
    }
    iteratePlugins() {}
    once(event: string, handler: (...args: any[]) => any) {
      this.on(event, handler);
    }
    log() {}
    info() {}

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] as never[], ...this.state };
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
  useT: () => (key: string, fallback?: string, params?: Record<string, any>) => {
    let text = fallback || key;
    for (const [name, value] of Object.entries(params || {})) {
      text = text.replaceAll(`{{${name}}}`, String(value));
    }
    return text;
  },
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: (owner: string) => {
        h.lockOwners.add(owner);
        h.locked = true;
      },
      releaseLock: (owner: string) => {
        h.lockOwners.delete(owner);
        h.locked = h.lockOwners.size > 0;
      },
    }),
}));

import { useUppyUploader, type UploadedFile } from './new.uploader';

const NOTICE_PREFIX =
  'The upload finished after the composer closed. Saved to Files: ';
const NEUTRAL_NOTICE_PREFIX =
  'The upload finished after you left the page. Saved to Files: ';
const COMPOSER_NOTICE = {
  key: 'upload_finished_after_composer_closed',
  fallback:
    'The upload finished after the composer closed. Saved to Files: {{files}}',
};

const uploadLimits = {
  maxBytes: 1024 * 1024 * 1024,
  image: { maxBytes: 50 * 1024 * 1024 },
  video: { maxBytes: 1024 * 1024 * 1024 },
  audio: { maxBytes: 50 * 1024 * 1024 },
  document: { maxBytes: 50 * 1024 * 1024 },
};

const file = (name: string) => ({ name, size: 10, type: 'image/png' });

const localComplete = (id: string, name: string, order = 0) => ({
  successful: [
    {
      id,
      meta: { addedOrder: String(order) },
      response: { body: { id: `media-${name}`, name } },
    },
  ],
  failed: [] as never[],
});

const transloaditComplete = (id: string, name: string, order = 0) =>
  multiTransloaditComplete([{ id, name, order }]);

const multiTransloaditComplete = (
  entries: { id: string; name: string; order?: number }[]
) => ({
  successful: entries.map(({ id, name, order = 0 }) => ({
    id,
    meta: { addedOrder: String(order) },
    response: { body: {} },
  })),
  failed: [] as never[],
  transloadit: [
    {
      results: {
        ':original': entries.map(({ name, order = 0 }) => ({
          url: `https://cdn.test/${name}`,
          name,
          user_meta: { addedOrder: String(order) },
        })),
      },
    },
  ],
});

const rendered = (
  lateSaveNotice: { key: string; fallback: string } | null = COMPOSER_NOTICE,
  options: { onLateSavedMedia?: (files: UploadedFile[]) => void } = {}
) => {
  const onUploadSuccess = vi.fn();
  const onLateSavedMedia = options.onLateSavedMedia;
  const onFileUploadSuccess = vi.fn();
  const onFileUploadError = vi.fn();
  const onEnd = vi.fn();
  const onStart = vi.fn();
  const hook = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      ...(onLateSavedMedia ? { onLateSavedMedia } : {}),
      onFileUploadSuccess,
      onFileUploadError,
      onStart,
      onEnd,
      allowedFileTypes: 'image/*',
      folderId: h.folderId,
      lateSaveNotice: lateSaveNotice ?? undefined,
    })
  );
  return {
    ...hook,
    uppy: h.instances[0],
    onUploadSuccess,
    onLateSavedMedia,
    onFileUploadSuccess,
    onFileUploadError,
    onEnd,
    onStart,
  };
};

const queue = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile(file(name));
  });
  return id;
};

const holdSaveMedia = (
  responseFor: (body: any) => Record<string, any> = (body) => ({
    id: `media-${body.name}`,
    name: body.name,
    originalName: body.originalName,
    path: `/uploads/${body.name}`,
    type: 'image',
    folderId: h.savedFolderId,
  })
) => {
  const pending: Array<() => void> = [];
  h.fetch = vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') {
      return Promise.resolve({ ok: true, json: async () => uploadLimits });
    }
    if (url === '/files/save-media') {
      const body = JSON.parse(init?.body ?? '{}');
      return new Promise((resolve) => {
        pending.push(() =>
          resolve({
            ok: true,
            json: async () => responseFor(body),
          })
        );
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  return {
    pendingCount: () => pending.length,
    resolveAll: () => pending.forEach((resolve) => resolve()),
  };
};

// Start a Transloadit completion while the host is still mounted so the
// save-media requests are in flight, then return before they resolve.
const startPendingSave = async (uppy: any, result: any) => {
  let completion!: Promise<any>;
  await act(async () => {
    completion = uppy.emit('complete', result);
    await Promise.resolve();
  });
  return { completion };
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = [];
  h.folderId = null;
  h.savedFolderId = null;
  h.locked = false;
  h.lockOwners = new Set();
  h.toasts = [];
  h.cancelAllCalls = 0;
  h.fetch = vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') {
      return Promise.resolve({ ok: true, json: async () => uploadLimits });
    }
    if (url === '/files/save-media') {
      const body = JSON.parse(init?.body ?? '{}');
      return Promise.resolve({
        ok: true,
        json: async () => ({
          id: `media-${body.name}`,
          name: body.name,
          originalName: body.originalName,
          path: `/uploads/${body.name}`,
          type: 'image',
          folderId: h.savedFolderId,
        }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader when the composer unmounts mid-batch', () => {
  it('still hands a completed local batch to a mounted host and shows no notice', async () => {
    const { uppy, onUploadSuccess } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png'));
    });

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toasts).toHaveLength(0);
    expect(h.locked).toBe(false);
  });

  it('does not call the stale host callback and shows a sticky notice naming the saved file after unmount', async () => {
    h.transloadit = ['transloadit-key'];
    const save = holdSaveMedia();
    const { uppy, onUploadSuccess, onFileUploadSuccess, onStart, unmount } =
      rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    expect(h.locked).toBe(true);
    const { completion } = await startPendingSave(
      uppy,
      transloaditComplete(id, 'a.png')
    );
    expect(save.pendingCount()).toBe(1);

    unmount();
    await act(async () => {
      await uppy.emit('upload-start');
    });
    await act(async () => {
      save.resolveAll();
      await completion;
    });

    // The saved row exists in Files, but the unmounted editor must not be
    // treated as a delivery target.
    expect(h.fetch).toHaveBeenCalledWith('/files/save-media', expect.anything());
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      [
        `${NOTICE_PREFIX}a.png`,
        'success',
        '/files',
        'Open in Files',
        true,
      ],
    ]);
    expect(h.locked).toBe(false);
  });

  it('names up to three saved files and counts the rest', async () => {
    h.transloadit = ['transloadit-key'];
    const save = holdSaveMedia();
    const { uppy, unmount } = rendered();
    await act(async () => {});

    const names = ['a.png', 'b.png', 'c.png', 'd.png'];
    const entries = names.map((name, index) => ({
      id: queue(uppy, name),
      name,
      order: index,
    }));
    const { completion } = await startPendingSave(
      uppy,
      multiTransloaditComplete(entries)
    );
    unmount();

    await act(async () => {
      save.resolveAll();
      await completion;
    });

    expect(h.toasts[0][0]).toBe(
      `${NOTICE_PREFIX}a.png, b.png, c.png (+1)`
    );
    expect(h.toasts[0][4]).toBe(true);
  });

  it('links the folder the saved rows were filed in', async () => {
    h.transloadit = ['transloadit-key'];
    h.folderId = 'host folder';
    h.savedFolderId = 'batch folder';
    const save = holdSaveMedia();
    const { uppy, unmount } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    const { completion } = await startPendingSave(
      uppy,
      transloaditComplete(id, 'a.png')
    );
    unmount();

    await act(async () => {
      save.resolveAll();
      await completion;
    });

    expect(h.toasts).toEqual([
      [
        expect.any(String),
        'success',
        '/files?folderId=batch%20folder',
        'Open in Files',
        true,
      ],
    ]);
  });

  it('links the Files root when the rows were filed at the root despite a host folder', async () => {
    h.transloadit = ['transloadit-key'];
    h.folderId = 'host folder';
    h.savedFolderId = null;
    const save = holdSaveMedia();
    const { uppy, unmount } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    const { completion } = await startPendingSave(
      uppy,
      transloaditComplete(id, 'a.png')
    );
    unmount();

    await act(async () => {
      save.resolveAll();
      await completion;
    });

    expect(h.toasts).toContainEqual([
      expect.any(String),
      'success',
      '/files',
      'Open in Files',
      true,
    ]);
  });

  it('links the Files root when a batch spans more than one folder', async () => {
    h.transloadit = ['transloadit-key'];
    const save = holdSaveMedia((body) => ({
      id: `media-${body.name}`,
      name: body.name,
      originalName: body.originalName,
      path: `/uploads/${body.name}`,
      type: 'image',
      folderId: body.name === 'a.png' ? 'f1' : 'f2',
    }));
    const { uppy, unmount } = rendered();
    await act(async () => {});

    const first = queue(uppy, 'a.png');
    const second = queue(uppy, 'b.png');
    const { completion } = await startPendingSave(
      uppy,
      multiTransloaditComplete([
        { id: first, name: 'a.png', order: 0 },
        { id: second, name: 'b.png', order: 1 },
      ])
    );
    unmount();

    await act(async () => {
      save.resolveAll();
      await completion;
    });

    expect(h.toasts[0][2]).toBe('/files');
  });

  it('uses host-neutral copy for a host that did not opt in to composer wording', async () => {
    h.transloadit = ['transloadit-key'];
    const save = holdSaveMedia();
    const { uppy, unmount } = rendered(null);
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    const { completion } = await startPendingSave(
      uppy,
      transloaditComplete(id, 'a.png')
    );
    unmount();

    await act(async () => {
      save.resolveAll();
      await completion;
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

  it('keeps a sticky warning when a mounted host throws while accepting saved media', async () => {
    h.transloadit = ['transloadit-key'];
    const { uppy, onUploadSuccess } = rendered();
    onUploadSuccess.mockImplementation(() => {
      throw new Error('composer is gone');
    });
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    await act(async () => {
      await expect(
        uppy.emit('complete', transloaditComplete(id, 'a.png'))
      ).rejects.toBeInstanceOf(Error);
    });

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.toasts).toEqual([
      [
        'Uploaded 1 file — Saved to Files',
        'warning',
        '/files',
        'Open in Files',
        true,
      ],
    ]);
    expect(h.locked).toBe(false);
  });

  it('aborts a local completion that arrives after unmount without any save or notice', async () => {
    const { uppy, onUploadSuccess, unmount } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'a.png');
    unmount();

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'a.png'));
    });

    expect(h.cancelAllCalls).toBe(1);
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalledWith('/files/save-media', expect.anything());
    expect(h.toasts).toEqual([]);
    expect(h.locked).toBe(false);
  });

  it('keeps a local upload alive after unmount and forwards persisted rows to onLateSavedMedia', async () => {
    const onLateSavedMedia = vi.fn();
    const {
      uppy,
      onUploadSuccess,
      onFileUploadSuccess,
      unmount,
    } = rendered(COMPOSER_NOTICE, { onLateSavedMedia });
    await act(async () => {});

    const id = queue(uppy, 'late.png');
    unmount();
    // The in-flight local request must not be cancelled: its response is what
    // proves the server persisted the File row.
    expect(h.cancelAllCalls).toBe(0);

    await act(async () => {
      await uppy.emit('complete', localComplete(id, 'late.png'));
    });

    expect(onLateSavedMedia).toHaveBeenCalledWith([
      { id: 'media-late.png', name: 'late.png' },
    ]);
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      [
        `${NOTICE_PREFIX}late.png`,
        'success',
        '/files',
        'Open in Files',
        true,
      ],
    ]);
  });

  it('surfaces a failed upload as a warning once the host is gone', async () => {
    const { uppy, onFileUploadError, unmount } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'late.png');
    unmount();

    await act(async () => {
      await uppy.emit('upload-error', uppy.files[id], { message: 'Network down' });
    });

    // The host callback raised the only global warning on the release base; the
    // unmounted host must not swallow that signal.
    expect(onFileUploadError).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([['Could not upload late.png.', 'warning']]);
  });

  it('keeps a mounted host as the only error target', async () => {
    const { uppy, onFileUploadError } = rendered();
    await act(async () => {});

    const id = queue(uppy, 'late.png');

    await act(async () => {
      await uppy.emit('upload-error', uppy.files[id], { message: 'Network down' });
    });

    expect(onFileUploadError).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'late.png' }),
      'Could not upload late.png.'
    );
    expect(h.toasts).toEqual([]);
  });
});
