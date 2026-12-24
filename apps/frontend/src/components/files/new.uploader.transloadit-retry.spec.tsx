import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  transloadit: [] as string[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  saveRequests: [] as Array<{
    body: any;
    resolve: (value: any) => void;
  }>,
  toast: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    handlers = new Map<string, ((...args: any[]) => any)[]>();
    onceHandlers = new Map<string, ((...args: any[]) => any)[]>();
    files: Record<string, any> = {};
    counter = 0;

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor() {}
    use() {}
    setOptions() {}
    setFileMeta() {}
    log() {}
    info() {}
    setState() {}
    clear() {
      this.files = {};
    }

    cancelAll() {}

    on(event: string, handler: (...args: any[]) => any) {
      const list = this.handlers.get(event) || [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }

    once(event: string, handler: (...args: any[]) => any) {
      const list = this.onceHandlers.get(event) || [];
      list.push(handler);
      this.onceHandlers.set(event, list);
      return this;
    }

    emit(event: string, ...args: any[]) {
      const handlers = this.handlers.get(event) || [];
      const onceHandlers = this.onceHandlers.get(event) || [];
      this.onceHandlers.delete(event);
      return Promise.all([
        ...handlers.map((handler) => handler(...args)),
        ...onceHandlers.map((handler) => handler(...args)),
      ]);
    }

    iteratePlugins(callback: (plugin: any) => void) {
      callback({ id: 'ThumbnailGenerator', queueProcessing: false });
    }

    getFiles() {
      return Object.values(this.files);
    }

    getFile(id: string) {
      return this.files[id];
    }

    getState() {
      return { files: this.files, info: [] as never[] };
    }

    addFile(file: any) {
      const id = file.id || `file-${++this.counter}`;
      const stored = { ...file, id, progress: { percentage: 0 } };
      this.files[id] = stored;
      this.emit('file-added', stored);
      return id;
    }

    setFileState(id: string, state: any) {
      this.files[id] = { ...this.files[id], ...state };
    }

    removeFile(id: string) {
      const file = this.files[id];
      if (!file) return;
      delete this.files[id];
      this.emit('file-removed', file);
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
  useToaster: () => ({ show: h.toast }),
}));
vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT: () => (
      _key: string,
      fallback?: string,
      params?: Record<string, unknown>
    ) =>
      String(fallback ?? _key).replace(/{{(\w+)}}/g, (match, name) =>
        params && name in params ? String(params[name]) : match
      ),
  })
);
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: vi.fn(),
      releaseLock: vi.fn(),
      setLocked: vi.fn(),
    }),
}));
vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: (): undefined => undefined,
}));
vi.mock(
  '@postmill-ai/frontend/components/media-tools/designer/read-error-message',
  () => ({ readErrorMessage: async (_res: unknown, fallback: string) => fallback })
);

import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 10 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
};

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const savedMedia = (name: string) => ({
  id: `media-${name}`,
  name,
  originalName: name,
  path: `/uploads/${name}`,
  thumbnail: null as null,
  type: 'image',
});

const transloaditStatus = (
  assemblyId: string,
  entries: Array<{ name: string; order?: number }>
) => ({
  assembly_id: assemblyId,
  results: {
    ':original': entries.map(({ name, order }, index) => ({
      url: `https://cdn.test/${name}`,
      name,
      user_meta: { addedOrder: String(order ?? index) },
    })),
  },
});

const renderUploader = (props: Record<string, unknown> = {}) => {
  const onUploadSuccess = vi.fn();
  const onFileUploadSuccess = vi.fn();
  const onFileUploadError = vi.fn();
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess,
      onFileUploadSuccess,
      onFileUploadError,
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes: 'image/*',
      preserveFilesOnError: true,
      ...props,
    })
  );
  return {
    uppy: h.instances[0],
    onUploadSuccess,
    onFileUploadSuccess,
    onFileUploadError,
  };
};

const addFile = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile({ name, size: 10, type: 'image/png' });
  });
  return id;
};

beforeEach(() => {
  h.instances = [];
  h.transloadit = ['transloadit-key', 'template-id'];
  h.fetch = null;
  h.saveRequests = [];
  h.toast.mockReset();
  h.fetch = vi.fn((url: string, init?: any) => {
    if (url === '/files/limits') {
      return Promise.resolve(okResponse(limits));
    }
    if (url === '/files/save-media') {
      return new Promise((resolve) => {
        h.saveRequests.push({ body: JSON.parse(init?.body ?? '{}'), resolve });
      });
    }
    return Promise.resolve(okResponse({}));
  });
});

afterEach(() => {
  cleanup();
});

describe('useUppyUploader Transloadit per-file retry', () => {
  it('saves a retried file when its assembly completes without a complete event', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    const id = addFile(uppy, 'retried.png');
    uppy.setFileState(id, { error: 'Upload failed' });

    const file = uppy.getFile(id);
    await act(async () => {
      await uppy.emit('upload-retry', file);
    });
    // The retry runs in a fresh assembly.
    uppy.setFileState(id, { transloadit: { assembly: 'assembly-retry' } });

    let completion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      completion = uppy.emit(
        'transloadit:complete',
        transloaditStatus('assembly-retry', [{ name: 'retried.png' }])
      );
      await Promise.resolve();
    });

    expect(h.saveRequests).toHaveLength(1);
    expect(h.saveRequests[0].body).toEqual({
      name: 'retried.png',
      originalName: 'retried.png',
      path: 'https://cdn.test/retried.png',
      saveAttemptKey: expect.any(String),
    });

    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('retried.png')));
      await completion;
    });

    await waitFor(() =>
      expect(onFileUploadSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'media-retried.png' })
      )
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-retried.png' }),
    ]);
    expect(uppy.getState().files[id]).toBeUndefined();
  });

  it('saves a shared assembly once when the retry and its batch both complete', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    const retriedId = addFile(uppy, 'retried.png');
    const otherId = addFile(uppy, 'other.png');
    uppy.setFileState(retriedId, {
      error: 'Upload failed',
      transloadit: { assembly: 'assembly-shared' },
    });
    uppy.setFileState(otherId, {
      transloadit: { assembly: 'assembly-shared' },
    });

    // The batch assembly is still open, so the retry reuses it instead of
    // creating a fresh assembly.
    await act(async () => {
      await uppy.emit('upload-retry', uppy.getFile(retriedId));
    });

    const status = transloaditStatus('assembly-shared', [
      { name: 'retried.png', order: 0 },
      { name: 'other.png', order: 1 },
    ]);

    let assemblyCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      assemblyCompletion = uppy.emit('transloadit:complete', status);
      await Promise.resolve();
    });

    expect(
      h.saveRequests.map((request) => request.body.name).sort()
    ).toEqual(['other.png', 'retried.png']);

    let batchCompletion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      batchCompletion = uppy.emit('complete', {
        successful: [
          { id: retriedId, meta: { addedOrder: '0' }, response: { body: {} } },
          { id: otherId, meta: { addedOrder: '1' }, response: { body: {} } },
        ],
        failed: [],
        transloadit: [status],
      });
      await Promise.resolve();
    });

    // The batch completion must not persist or announce the same results again.
    expect(h.saveRequests).toHaveLength(2);

    await act(async () => {
      h.saveRequests.forEach((request, index) => {
        request.resolve(
          okResponse(
            savedMedia(index === 0 ? 'retried.png' : 'other.png')
          )
        );
      });
      await assemblyCompletion;
      await batchCompletion;
    });

    expect(onFileUploadSuccess).toHaveBeenCalledTimes(2);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-retried.png' }),
      expect.objectContaining({ id: 'media-other.png' }),
    ]);
    expect(uppy.getState().files[retriedId]).toBeUndefined();
    expect(uppy.getState().files[otherId]).toBeUndefined();
  });


  it('drops a refused save-media envelope and warns when the retried save fails', async () => {
    const refusedEnvelope = { statusCode: 402, message: 'Payment required' };
    const refusedResponse = {
      ok: false,
      status: 402,
      json: vi.fn(async () => refusedEnvelope),
    };
    h.fetch = vi.fn((url: string) => {
      if (url === '/files/limits') return Promise.resolve(okResponse(limits));
      if (url === '/files/save-media') return Promise.resolve(refusedResponse);
      return Promise.resolve(okResponse({}));
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    const id = addFile(uppy, 'refused.png');
    await act(async () => {
      await uppy.emit('upload-retry', uppy.getFile(id));
    });
    uppy.setFileState(id, { transloadit: { assembly: 'assembly-refused' } });

    await act(async () => {
      await uppy.emit(
        'transloadit:complete',
        transloaditStatus('assembly-refused', [{ name: 'refused.png' }])
      );
    });

    expect(refusedResponse.json).not.toHaveBeenCalled();
    expect(onFileUploadSuccess).not.toHaveBeenCalled();
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith(
      'Could not save the uploaded media "refused.png".',
      'warning'
    );
    expect(uppy.getState().files[id]).toBeUndefined();
  });

  it('saves a retried result whose user_meta is missing', async () => {
    h.fetch = vi.fn((url: string, init?: any) => {
      if (url === '/files/limits') return Promise.resolve(okResponse(limits));
      if (url === '/files/save-media') {
        const body = JSON.parse(init?.body ?? '{}');
        return Promise.resolve(okResponse(savedMedia(body.name)));
      }
      return Promise.resolve(okResponse({}));
    });

    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    const id = addFile(uppy, 'unannotated.png');
    await act(async () => {
      await uppy.emit('upload-retry', uppy.getFile(id));
    });
    uppy.setFileState(id, { transloadit: { assembly: 'assembly-unannotated' } });

    await act(async () => {
      await uppy.emit('transloadit:complete', {
        assembly_id: 'assembly-unannotated',
        results: {
          ':original': [
            {
              url: 'https://cdn.test/unannotated.png',
              name: 'unannotated.png',
            },
          ],
        },
      });
    });

    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-unannotated.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-unannotated.png' }),
    ]);
    expect(uppy.getState().files[id]).toBeUndefined();
  });

  it('still saves an ordinary Transloadit batch from the complete event', async () => {
    const { uppy, onUploadSuccess, onFileUploadSuccess } = renderUploader();
    await act(async () => {});

    const id = addFile(uppy, 'batch.png');
    uppy.setFileState(id, { transloadit: { assembly: 'assembly-batch' } });
    const status = transloaditStatus('assembly-batch', [{ name: 'batch.png' }]);

    let completion: Promise<unknown> = Promise.resolve();
    await act(async () => {
      completion = uppy.emit('complete', {
        successful: [
          { id, meta: { addedOrder: '0' }, response: { body: {} } },
        ],
        failed: [],
        transloadit: [status],
      });
      await Promise.resolve();
    });

    expect(h.saveRequests).toHaveLength(1);
    await act(async () => {
      h.saveRequests[0].resolve(okResponse(savedMedia('batch.png')));
      await completion;
    });

    expect(onFileUploadSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'media-batch.png' })
    );
    expect(onUploadSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'media-batch.png' }),
    ]);
    expect(uppy.getState().files[id]).toBeUndefined();
  });

  it('does not save an ordinary Transloadit batch from its completion event', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const id = addFile(uppy, 'batch.png');
    uppy.setFileState(id, { transloadit: { assembly: 'assembly-batch' } });

    await act(async () => {
      await uppy.emit(
        'transloadit:complete',
        transloaditStatus('assembly-batch', [{ name: 'batch.png' }])
      );
    });

    expect(h.saveRequests).toHaveLength(0);
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(uppy.getState().files[id]).toBeDefined();
  });

  it('ignores a retry completion for a different assembly', async () => {
    const { uppy, onUploadSuccess } = renderUploader();
    await act(async () => {});

    const id = addFile(uppy, 'pending.png');
    uppy.setFileState(id, { error: 'Upload failed' });
    await act(async () => {
      await uppy.emit('upload-retry', uppy.getFile(id));
    });
    uppy.setFileState(id, { transloadit: { assembly: 'assembly-own' } });

    await act(async () => {
      await uppy.emit(
        'transloadit:complete',
        transloaditStatus('assembly-other', [{ name: 'other.png' }])
      );
    });

    expect(h.saveRequests).toHaveLength(0);
    expect(onUploadSuccess).not.toHaveBeenCalled();
    expect(uppy.getState().files[id]).toBeDefined();
  });
});
