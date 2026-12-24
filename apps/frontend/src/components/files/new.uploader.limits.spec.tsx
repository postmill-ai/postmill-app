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
    preprocessors: ((fileIDs: string[]) => Promise<void>)[] = [];

    constructor() {
      h.instances.push(this);
    }

    addPreProcessor(callback: (fileIDs: string[]) => Promise<void>) {
      this.preprocessors.push(callback);
    }

    use() {}

    on(event: string, callback: (...args: any[]) => any) {
      (this.handlers[event] ||= []).push(callback);
    }

    once() {}

    iteratePlugins() {}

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
      return { files: this.files, info: [] as never[] };
    }

    clear() {}

    cancelAll() {}

    log() {}

    info() {}

    addFile(file: any) {
      this.files[file.id] = { ...file };
      for (const handler of this.handlers['file-added'] || []) {
        handler(this.files[file.id]);
      }
      return file.id;
    }

    runPreProcessors(fileIDs: string[]) {
      return Promise.all(this.preprocessors.map((callback) => callback(fileIDs)));
    }
  }

  return { default: Uppy, Uppy, BasePlugin };
});

vi.mock('@uppy/compressor', () => ({
  default: class Compressor {},
}));

vi.mock('@uppy/react', () => ({
  Dashboard: (): null => null,
}));

vi.mock('@postmill-ai/react/helpers/uppy.upload', () => ({
  getUppyUploadPlugin: () => ({ plugin: class Plugin {}, options: {} }),
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://backend.test',
    disableImageCompression: true,
    transloadit: [] as never[],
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
    selector({
      acquireLock: () => {},
      releaseLock: () => {},
    }),
}));

const messages: Record<string, string> = {
  file_upload_limit_exceeded_detailed:
    '{{fileName}} is {{fileSize}}; the {{category}} limit is {{maxSize}}.',
};

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, vars?: Record<string, unknown>) => {
    let text = messages[key] ?? fallback;
    for (const [name, value] of Object.entries(vars ?? {})) {
      text = text.split(`{{${name}}}`).join(String(value));
    }
    return text;
  },
}));

vi.mock('@postmill-ai/frontend/components/files/uppy.a11y', () => ({
  useUppyDashboardA11y: (): undefined => undefined,
}));

import { useUppyUploader } from './new.uploader';

const MB = 1024 * 1024;

const limits = (imageMaxBytes: number) => ({
  maxBytes: 1024 * MB,
  image: { maxBytes: imageMaxBytes },
  video: { maxBytes: 1024 * MB },
  audio: { maxBytes: 50 * MB },
  document: { maxBytes: 50 * MB },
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

const imageFile = (name: string, size = 512 * 1024) => ({
  id: `file-${name}`,
  name,
  type: 'image/png',
  size,
});

const renderUploader = () => {
  renderHook(() =>
    useUppyUploader({
      onUploadSuccess: vi.fn(),
      onStart: vi.fn(),
      onEnd: vi.fn(),
      allowedFileTypes: 'image/*',
    })
  );
  return h.instances[0];
};

const flushLimits = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

beforeEach(() => {
  h.instances = [];
  h.setLocked.mockReset();
  h.toast.mockReset();
  h.fetch = vi.fn(async () => okResponse(limits(50 * MB))) as any;
});

afterEach(() => {
  cleanup();
});

// Every refusal shape `afterRequest`/`useFetch` can hand back to the uploader:
// 402/406/403 NO_WORKSPACE (entitlement refusals), a plain RBAC 403, a throttled
// 429 and a server 500. None may replace the limit table with an error envelope.
const refusedLimitsResponses = [
  { status: 402, error: 'PAYMENT_REQUIRED' },
  { status: 403, error: 'NO_WORKSPACE' },
  { status: 403, error: 'FORBIDDEN' },
  { status: 406, error: 'TRIAL_FINISH_REQUIRED' },
  { status: 429, error: 'TOO_MANY_REQUESTS' },
  { status: 500, error: 'INTERNAL_SERVER_ERROR' },
] as const;

describe('useUppyUploader /files/limits handling', () => {
  for (const { status, error } of refusedLimitsResponses) {
    it(`keeps the safe defaults when the limits response is refused (${status} ${error})`, async () => {
      h.fetch = vi.fn(async () =>
        refusedResponse(status, {
          statusCode: status,
          message: 'Could not read upload limits',
          error,
        })
      ) as any;

      const uppy = renderUploader();
      await flushLimits();

      const file = imageFile('a.png');
      uppy.addFile(file);

      expect(uppy.files[file.id]).toBeDefined();
      expect(h.toast).not.toHaveBeenCalled();
    });
  }

  it('still applies the server limits when the response is OK', async () => {
    h.fetch = vi.fn(async () => okResponse(limits(MB))) as any;

    const uppy = renderUploader();
    await flushLimits();

    const file = imageFile('big.png', 2 * MB);
    uppy.addFile(file);

    expect(uppy.files[file.id]).toBeUndefined();
    expect(h.toast).toHaveBeenCalledWith(
      'big.png is 2 MB; the image limit is 1 MB.',
      'warning'
    );
  });
});
