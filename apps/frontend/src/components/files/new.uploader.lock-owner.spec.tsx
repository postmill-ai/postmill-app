import React from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as any[],
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  toast: vi.fn(),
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
    setOptions() {}
    setFileMeta() {}
    log() {}
    info() {}
    iteratePlugins() {
      return [];
    }
    once() {}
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

    emit(event: string, ...args: any[]) {
      const handlers = this.handlers.get(event) || [];
      return Promise.all(handlers.map((handler) => handler(...args)));
    }

    getFiles() {
      return Object.values(this.files);
    }

    getState() {
      return { files: this.files, info: [] };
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
      if (!this.files[id]) return;
      delete this.files[id];
    }
  }

  return { default: FakeUppy, BasePlugin: class {} };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {
    prepareUpload() {}
  },
}));
vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class {}, options: {} }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: [],
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.toast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));

import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useUppyUploader } from './new.uploader';

const limits = {
  maxBytes: 1024 ** 3,
  image: { maxBytes: 10 * 1024 ** 2 },
  video: { maxBytes: 1024 ** 3 },
  audio: { maxBytes: 50 * 1024 ** 2 },
  document: { maxBytes: 50 * 1024 ** 2 },
};

const file = (name: string) => ({ name, size: 10, type: 'image/png' });

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const localComplete = (entries: Array<{ id: string; name: string }>) => ({
  successful: entries.map(({ id, name }) => ({
    id,
    meta: { addedOrder: '0' },
    response: { body: { id: `media-${name}`, path: `/uploads/${name}` } },
  })),
  failed: [],
});

const renderUploader = () => {
  const view = renderHook(() =>
    useUppyUploader({
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes: 'image/*',
    }),
  );
  return {
    uppy: h.instances[h.instances.length - 1],
    unmount: view.unmount,
  };
};

const addFile = (uppy: any, name: string) => {
  let id = '';
  act(() => {
    id = uppy.addFile(file(name));
  });
  return id;
};

beforeEach(() => {
  useLaunchStore.getState().reset();
  h.instances = [];
  h.toast.mockClear();
  h.fetch = vi.fn((url: string) =>
    url === '/files/limits'
      ? Promise.resolve(okResponse(limits))
      : Promise.resolve(okResponse({})),
  );
});

afterEach(() => {
  cleanup();
  useLaunchStore.getState().reset();
});

describe('useUppyUploader composer lock ownership', () => {
  it('does not let an unmounted uploader unlock a newer composer', async () => {
    const first = renderUploader();
    await act(async () => {});

    const firstFileId = addFile(first.uppy, 'a.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    // Closing composer A releases only A's lock slice.
    first.unmount();
    expect(useLaunchStore.getState().locked).toBe(false);

    // Composer B opens and starts its own batch.
    const second = renderUploader();
    await act(async () => {});
    const secondFileId = addFile(second.uppy, 'b.png');
    expect(useLaunchStore.getState().locked).toBe(true);

    // A's in-flight upload settles after B has started. Its stale completion
    // must not release B's lock.
    await act(async () => {
      await first.uppy.emit(
        'complete',
        localComplete([{ id: firstFileId, name: 'a.png' }]),
      );
    });

    expect(second.uppy.getState().files[secondFileId]).toBeDefined();
    expect(useLaunchStore.getState().locked).toBe(true);
    expect(useLaunchStore.getState().lockedBy).toHaveLength(1);

    await act(async () => {
      await second.uppy.emit(
        'complete',
        localComplete([{ id: secondFileId, name: 'b.png' }]),
      );
    });

    expect(useLaunchStore.getState().locked).toBe(false);
    expect(useLaunchStore.getState().lockedBy).toEqual([]);
  });

  it('gives a remounted editor at the same tree position a fresh lock owner', async () => {
    const props = {
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes: 'image/*',
    };
    const Child = () => {
      useUppyUploader(props);
      return null;
    };
    const Host = ({ show }: { show: boolean }) => (show ? <Child /> : null);

    const view = render(<Host show={true} />);
    await act(async () => {});
    const firstUppy = h.instances[h.instances.length - 1];
    const firstFileId = addFile(firstUppy, 'a.png');
    const firstOwner = useLaunchStore.getState().lockedBy[0];

    view.rerender(<Host show={false} />);
    expect(useLaunchStore.getState().lockedBy).toEqual([]);

    view.rerender(<Host show={true} />);
    await act(async () => {});
    const secondUppy = h.instances[h.instances.length - 1];
    addFile(secondUppy, 'b.png');
    const secondOwner = useLaunchStore.getState().lockedBy[0];

    expect(secondOwner).not.toBe(firstOwner);

    // A stale completion from the replaced mount at the same tree position
    // must not release the new mount's lock either.
    await act(async () => {
      await firstUppy.emit(
        'complete',
        localComplete([{ id: firstFileId, name: 'a.png' }])
      );
    });

    expect(useLaunchStore.getState().locked).toBe(true);
    expect(useLaunchStore.getState().lockedBy).toEqual([secondOwner]);
    view.unmount();
  });

  it('stays locked until every live uploader settles', async () => {
    const first = renderUploader();
    await act(async () => {});
    const firstFileId = addFile(first.uppy, 'a.png');

    const second = renderUploader();
    await act(async () => {});
    const secondFileId = addFile(second.uppy, 'b.png');

    await act(async () => {
      await first.uppy.emit(
        'complete',
        localComplete([{ id: firstFileId, name: 'a.png' }]),
      );
    });
    expect(useLaunchStore.getState().locked).toBe(true);

    await act(async () => {
      await second.uppy.emit(
        'complete',
        localComplete([{ id: secondFileId, name: 'b.png' }]),
      );
    });
    expect(useLaunchStore.getState().locked).toBe(false);
  });
});
