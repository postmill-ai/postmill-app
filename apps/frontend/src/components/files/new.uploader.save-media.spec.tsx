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
  useT: () => (_key: string, fallback: string, options?: Record<string, unknown>) =>
    fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      String(options?.[name] ?? '')
    ),
}));

vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: () => undefined,
}));

import { SAVE_MEDIA_LOOKUP_TIMEOUT_MS, useUppyUploader } from './new.uploader';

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

const unreadableResponse = () => ({
  ok: true,
  status: 200,
  json: async () => {
    throw new SyntaxError('Unexpected end of JSON input');
  },
});

// The row the server persisted for a Transloadit artifact: save-media stores
// the artifact URL as the File.path.
const persistedMedia = (name: string) => ({
  ...savedMedia(`media-${name}`, name),
  path: `https://cdn.test/${name}`,
});

const searchQuery = (url: string) =>
  new URL(url, 'http://backend.test').searchParams.get('q') || '';

// Every save returns a 2xx whose body cannot be parsed; the reconciliation
// lookup decides whether the row is surfaced or reported as unconfirmed.
const saveWithLookup = (lookup: (name: string) => unknown) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/files/limits') return okResponse(limits);
    if (url.startsWith('/files/search?')) return lookup(searchQuery(url));
    return unreadableResponse();
  });

const lookupCalls = () =>
  (h.fetch as any).mock.calls.filter(([url]: [string]) =>
    String(url).startsWith('/files/search?')
  );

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
      // A refusal is a definite non-save; no library reconciliation is needed.
      expect(lookupCalls()).toHaveLength(0);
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

describe('useUppyUploader persisted saves with unreadable responses', () => {
  const complete = async (
    files: Array<{ id: string; name: string }>
  ): Promise<void> => {
    await act(async () => {});
    const uppy = h.instances[0];
    await act(async () => {
      await uppy.emit('complete', transloaditComplete(files));
    });
  };

  it('surfaces the persisted row when a 2xx body cannot be read', async () => {
    h.fetch = saveWithLookup((name) => okResponse([persistedMedia(name)]));
    const { onUploadSuccess, onFileUploadSuccess, onEnd } = renderUploader();

    await complete([{ id: 'file-1', name: 'a.png' }]);

    expect(saveMediaBodies()).toEqual([
      {
        name: 'a.png',
        originalName: 'a.png',
        path: 'https://cdn.test/a.png',
      },
    ]);
    expect(lookupCalls()).toHaveLength(1);
    // The server committed the row, so the host receives it instead of a
    // failure notice that invites a duplicate retry.
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-a.png', path: 'https://cdn.test/a.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalled();
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('tells the user the file may already be in the library when it cannot be found', async () => {
    h.fetch = saveWithLookup(() => okResponse([]));
    const { onUploadSuccess, onFileUploadSuccess, onEnd } = renderUploader();

    await complete([{ id: 'file-1', name: 'a.png' }]);

    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    // The raw parse error must not leak into the warning.
    expect(h.toast).not.toHaveBeenCalledWith(
      'Unexpected end of JSON input',
      'warning'
    );
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files'
    );
    expect(onEnd).toHaveBeenCalled();
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('does not confirm a same-named row stored at a different path', async () => {
    h.fetch = saveWithLookup((name) =>
      okResponse([
        { ...savedMedia(`media-${name}`, name), path: 'https://cdn.test/other.png' },
      ])
    );
    const { onUploadSuccess } = renderUploader();

    await complete([{ id: 'file-1', name: 'a.png' }]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('reports an unconfirmed save when the library lookup is refused', async () => {
    h.fetch = saveWithLookup(() =>
      refusedResponse(503, { message: 'Service unavailable' })
    );
    const { onUploadSuccess } = renderUploader();

    await complete([{ id: 'file-1', name: 'a.png' }]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files'
    );
    expect(h.setLocked).toHaveBeenLastCalledWith(false);
  });

  it('reports an unconfirmed save when the library lookup throws', async () => {
    h.fetch = saveWithLookup(() => {
      throw new TypeError('Failed to fetch');
    });
    const { onUploadSuccess } = renderUploader();

    await complete([{ id: 'file-1', name: 'a.png' }]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('surfaces a persisted row after a dropped connection', async () => {
    h.fetch = vi.fn(async (url: string) => {
      if (url === '/files/limits') return okResponse(limits);
      if (url.startsWith('/files/search?')) {
        return okResponse([persistedMedia(searchQuery(url))]);
      }
      throw new TypeError('Failed to fetch');
    });
    const { onUploadSuccess } = renderUploader();

    await complete([{ id: 'file-1', name: 'a.png' }]);

    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-a.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('keeps every saved row in order when one body is unreadable', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      if (url.startsWith('/files/search?')) {
        return okResponse([persistedMedia(searchQuery(url))]);
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.name === 'b.png') return unreadableResponse();
      return okResponse(savedMedia(`media-${body.name}`, body.name));
    });
    const { onUploadSuccess, onFileUploadSuccess } = renderUploader();

    await complete([
      { id: 'file-1', name: 'a.png' },
      { id: 'file-2', name: 'b.png' },
    ]);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
      expect.objectContaining({ name: 'b.png' }),
    ]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('names every unconfirmed file in a multi-file batch', async () => {
    h.fetch = saveWithLookup(() => okResponse([]));
    const { onUploadSuccess } = renderUploader();

    await complete([
      { id: 'file-1', name: 'a.png' },
      { id: 'file-2', name: 'b.png' },
    ]);

    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Saved 0 of 2 files. Could not confirm: a.png, b.png. Check your Files library before uploading them again — they may already be there.',
      'warning',
      '/files',
      'Files'
    );
  });

  it('unlocks and reports unconfirmed when the library lookup never settles', async () => {
    vi.useFakeTimers();
    try {
      h.fetch = vi.fn(async (url: string) => {
        if (url === '/files/limits') return okResponse(limits);
        if (url.startsWith('/files/search?')) {
          // A stalled lookup: neither resolves nor rejects.
          return new Promise(() => {});
        }
        return unreadableResponse();
      });
      const { onUploadSuccess, onFileUploadSuccess, onEnd } = renderUploader();
      await act(async () => {});

      const uppy = h.instances[0];
      let completion: Promise<unknown> | undefined;
      act(() => {
        completion = uppy.emit(
          'complete',
          transloaditComplete([{ id: 'file-1', name: 'a.png' }])
        );
      });

      // The save rejected and the probe is hanging: nothing has been reported
      // yet, and the uploader is still locked.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(h.setLocked).not.toHaveBeenCalledWith(false);
      expect(h.toast).not.toHaveBeenCalled();

      // The bounded probe times out; the completion handler still finishes and
      // reports the file as unconfirmed instead of leaving it locked forever.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SAVE_MEDIA_LOOKUP_TIMEOUT_MS);
        await completion;
      });

      expect(h.setLocked).toHaveBeenLastCalledWith(false);
      expect(onEnd).toHaveBeenCalled();
      expect(onFileUploadSuccess).not.toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(h.toast).toHaveBeenCalledWith(
        'Could not confirm that a.png was saved. It may already be in your Files library; check there before uploading it again.',
        'warning',
        '/files',
        'Files'
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useUppyUploader mixed refused and unreadable save batches', () => {
  const complete = async (
    files: Array<{ id: string; name: string }>
  ): Promise<void> => {
    await act(async () => {});
    const uppy = h.instances[0];
    await act(async () => {
      await uppy.emit('complete', transloaditComplete(files));
    });
  };

  // The unconfirmed file is `a.png` (2xx with an unreadable body and no
  // persisted row); the refused file is `b.png` (402 with a server message).
  const savesMixed = () =>
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      if (url.startsWith('/files/search?')) return okResponse([]);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.name === 'a.png') return unreadableResponse();
      return refusedResponse(402, { message: 'Storage quota exceeded' });
    });

  it.each([
    ['unreadable first', ['a.png', 'b.png']],
    ['refused first', ['b.png', 'a.png']],
  ])(
    'surfaces the refusal and keeps the refused file out of the unconfirmed list (%s)',
    async (_label, names) => {
      h.fetch = savesMixed();
      const { onUploadSuccess, onFileUploadSuccess } = renderUploader();

      await complete(
        names.map((name, index) => ({ id: `file-${index + 1}`, name }))
      );

      expect(onFileUploadSuccess).not.toHaveBeenCalled();
      expect(onUploadSuccess).not.toHaveBeenCalled();
      expect(lookupCalls()).toHaveLength(1);
      expect(h.toast).toHaveBeenCalledTimes(1);
      const [message, variant, url, label] = h.toast.mock.calls[0];
      // One notice carries both outcomes: the definite refusal keeps its
      // message and only the unreadable file is named as unconfirmed.
      expect(message).toBe(
        'Saved 0 of 2 files. Storage quota exceeded. Could not confirm: a.png. Check your Files library before uploading them again — they may already be there.'
      );
      expect(variant).toBe('warning');
      expect(url).toBe('/files');
      expect(label).toBe('Files');
      expect(h.setLocked).toHaveBeenLastCalledWith(false);
    }
  );

  it('keeps a saved row when the same batch has a refusal and an unreadable save', async () => {
    h.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/files/limits') return okResponse(limits);
      if (url.startsWith('/files/search?')) return okResponse([]);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.name === 'b.png') return unreadableResponse();
      if (body.name === 'c.png') {
        return refusedResponse(402, { message: 'Storage quota exceeded' });
      }
      return okResponse(savedMedia(`media-${body.name}`, body.name));
    });
    const { onUploadSuccess, onFileUploadSuccess } = renderUploader();

    await complete([
      { id: 'file-1', name: 'a.png' },
      { id: 'file-2', name: 'b.png' },
      { id: 'file-3', name: 'c.png' },
    ]);

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'a.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'a.png' }),
    ]);
    expect(h.toast).toHaveBeenCalledTimes(1);
    const [message] = h.toast.mock.calls[0];
    expect(message).toContain('Saved 1 of 3 files');
    expect(message).toContain('Storage quota exceeded');
    expect(message).toContain('Could not confirm: b.png');
    expect(message).not.toContain('Could not confirm: c.png');
  });
});
