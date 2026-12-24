import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instance: null as any,
  destroyed: 0,
  cancelled: 0,
  setLocked: vi.fn(),
}));

vi.mock('@uppy/core', () => {
  class FakeUppy {
    files = new Map<string, any>();
    handlers = new Map<string, ((...args: any[]) => void)[]>();
    state = { files: {}, currentUploads: {} };
    addPreProcessor = vi.fn();
    use = vi.fn();
    setFileMeta = vi.fn();
    setOptions = vi.fn();
    info = vi.fn();
    log = vi.fn();
    constructor() {
      h.instance = this;
    }
    on(event: string, handler: (...args: any[]) => void) {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }
    iteratePlugins(callback: (plugin: any) => void) {
      callback({ id: 'ThumbnailGenerator', queueProcessing: false });
    }
    getFiles() {
      return [...this.files.values()];
    }
    getState() {
      return { files: Object.fromEntries(this.files) };
    }
    removeFile(id: string) {
      this.files.delete(id);
    }
    clear() {
      this.files.clear();
    }
    cancelAll() {
      h.cancelled += 1;
      this.files.clear();
    }
    destroy() {
      h.destroyed += 1;
    }
    emit(event: string, ...args: any[]) {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(...args);
      }
    }
  }
  return { default: FakeUppy };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {},
}));
vi.mock('@uppy/react', () => ({ Dashboard: (): null => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: '',
    disableImageCompression: true,
    transloadit: [] as never[],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(async () => ({
    json: async () => ({
      maxBytes: 1024,
      image: { maxBytes: 1024 },
      video: { maxBytes: 1024 },
      audio: { maxBytes: 1024 },
      document: { maxBytes: 1024 },
    }),
  })),
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => any) =>
    selector({
      acquireLock: () => {},
      releaseLock: () => {},
    }),
}));

import { useUppyUploader } from './new.uploader';

const Harness = ({
  onUploadSuccess,
}: {
  onUploadSuccess: (result: any) => void;
}): null => {
  useUppyUploader({
    onUploadSuccess,
    allowedFileTypes: 'image/*',
    onStart: vi.fn(),
    onEnd: vi.fn(),
  });
  return null;
};

beforeEach(() => {
  h.instance = null;
  h.destroyed = 0;
  h.cancelled = 0;
  h.setLocked.mockClear();
});

afterEach(() => {
  cleanup();
});

const completeResult = (id: string) => ({
  successful: [
    {
      id,
      meta: { addedOrder: 0 },
      response: { body: { id: `media-${id}` } },
    },
  ],
  failed: [] as never[],
  transloadit: [] as never[],
});

describe('useUppyUploader teardown after the composer is left', () => {
  it('destroys an idle uploader and its listeners on unmount', async () => {
    const { unmount } = render(<Harness onUploadSuccess={vi.fn()} />);
    await waitFor(() => expect(h.instance).not.toBeNull());

    unmount();

    expect(h.cancelled).toBe(1);
    expect(h.destroyed).toBe(1);
  });

  it('cancels an in-flight batch and ignores its late completion after unmount', async () => {
    const onUploadSuccess = vi.fn();
    const { unmount } = render(<Harness onUploadSuccess={onUploadSuccess} />);
    await waitFor(() => expect(h.instance).not.toBeNull());
    h.instance.files.set('file-1', { id: 'file-1' });

    unmount();

    expect(h.cancelled).toBe(1);
    expect(h.destroyed).toBe(1);

    h.instance.emit('complete', completeResult('file-1'));

    expect(onUploadSuccess).not.toHaveBeenCalled();
  });

  it('cancels every queued file and destroys the instance on unmount', async () => {
    const onUploadSuccess = vi.fn();
    const { unmount } = render(<Harness onUploadSuccess={onUploadSuccess} />);
    await waitFor(() => expect(h.instance).not.toBeNull());
    h.instance.files.set('file-1', { id: 'file-1' });
    h.instance.files.set('file-2', { id: 'file-2' });

    unmount();

    expect(h.cancelled).toBe(1);
    expect(h.destroyed).toBe(1);
    expect(h.instance.getFiles()).toHaveLength(0);
  });

  it('does not destroy a mounted uploader on completion', async () => {
    const onUploadSuccess = vi.fn();
    render(<Harness onUploadSuccess={onUploadSuccess} />);
    await waitFor(() => expect(h.instance).not.toBeNull());
    h.instance.files.set('file-1', { id: 'file-1' });

    h.instance.emit('complete', completeResult('file-1'));

    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
    expect(h.destroyed).toBe(0);
  });
});
