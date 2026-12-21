import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'stream';
import { HttpException } from '@nestjs/common';

const safeFetchMock = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: any[]) => safeFetchMock(...args),
}));

// Run the real capped reader, but at a tiny byte cap so the over-cap case does
// not stream half a gigabyte of fixtures through the shared test worker. The
// tool must still pass its production 512 MB cap — asserted below.
const capOverride = vi.hoisted(() => ({
  bytes: undefined as number | undefined,
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/utils/capped-stream',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@postmill-ai/nestjs-libraries/utils/capped-stream')
      >();
    return {
      ...actual,
      readResponseCapped: vi.fn(
        (
          res: Parameters<typeof actual.readResponseCapped>[0],
          maxBytes: number,
          reason?: string,
        ) =>
          actual.readResponseCapped(
            res,
            capOverride.bytes ?? maxBytes,
            reason,
          ),
      ),
    };
  },
);

import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { GenerateImageTool } from './generate.image.tool';
import { executeTool, makeOrganization, makeUser } from './__tests__/tool-test.harness';

const MAX_IMAGE_BYTES = 512 * 1024 * 1024;
const MAX_IMAGE_ERROR = 'Generated image exceeds the 512 MB limit';

describe('GenerateImageTool', () => {
  const org = makeOrganization();
  const user = makeUser();
  let aiDefaults: { textToImageResult: ReturnType<typeof vi.fn> };
  let fileService: {
    saveFile: ReturnType<typeof vi.fn>;
    findBySaveAttemptKey: ReturnType<typeof vi.fn>;
  };
  let writeBuffer: ReturnType<typeof vi.fn>;
  let removeFile: ReturnType<typeof vi.fn>;
  let storageService: {
    getLocalAdapterForOrg: ReturnType<typeof vi.fn>;
    assertWithinQuota: ReturnType<typeof vi.fn>;
  };
  let notificationService: {
    notifyGeneratedImageSaved: ReturnType<typeof vi.fn>;
    notifyGeneratedImageNotSaved: ReturnType<typeof vi.fn>;
  };
  let tool: GenerateImageTool;

  beforeEach(() => {
    vi.clearAllMocks();
    capOverride.bytes = undefined;
    safeFetchMock.mockReset();
    aiDefaults = {
      textToImageResult: vi.fn().mockResolvedValue({
        multi: false,
        image: 'https://cdn/img.png',
        images: ['https://cdn/img.png'],
      }),
    };
    fileService = {
      saveFile: vi.fn().mockResolvedValue({
        id: 'file-1',
        name: 'generated-image-123.png',
        path: '/uploads/x.png',
      }),
      findBySaveAttemptKey: vi.fn().mockResolvedValue(null),
    };
    writeBuffer = vi.fn().mockResolvedValue('/uploads/x.png');
    removeFile = vi.fn().mockResolvedValue(undefined);
    storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }),
    };
    notificationService = {
      notifyGeneratedImageSaved: vi.fn().mockResolvedValue(undefined),
      notifyGeneratedImageNotSaved: vi.fn().mockResolvedValue(undefined),
    };
    tool = new GenerateImageTool(
      aiDefaults as any,
      fileService as any,
      storageService as any,
      notificationService as any,
    );
  });

  const run = () =>
    executeTool(tool, {
      inputData: { prompt: 'a cat' },
      organization: org,
      user,
      access: { mode: 'user' },
    });

  const okResponse = () => ({
    ok: true,
    status: 200,
    headers: { get: (k: string) => (k === 'content-type' ? 'image/png' : null) },
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  });

  it('generates and saves an image in user mode', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    const res = await run();
    expect(aiDefaults.textToImageResult).toHaveBeenCalledWith(
      org.id,
      'a cat',
      { userId: user.id, storeArtifact: true },
    );
    expect(res).toEqual({ id: 'file-1', path: '/uploads/x.png' });
    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(org.id, 3);
    expect(writeBuffer).toHaveBeenCalled();
    expect(fileService.saveFile.mock.calls[0][5]).toBe(3);
    expect(fileService.saveFile.mock.calls[0][6]).toEqual({
      saveAttemptKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(notificationService.notifyGeneratedImageSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      {
        id: 'file-1',
        name: 'generated-image-123.png',
        path: '/uploads/x.png',
      },
    );
    expect(notificationService.notifyGeneratedImageNotSaved).not.toHaveBeenCalled();
  });

  it('reuses the file stored by the media service without a second storage write', async () => {
    const storedFile = {
      id: 'stored-file',
      name: 'ai-image-1.png',
      path: 'http://localhost/uploads/stored.png',
    };
    aiDefaults.textToImageResult.mockResolvedValue({
      multi: false,
      image: storedFile.path,
      images: [storedFile.path],
      storedFile,
    });

    const res = await run();

    expect(res).toEqual({ id: storedFile.id, path: storedFile.path });
    expect(safeFetchMock).not.toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
    expect(notificationService.notifyGeneratedImageSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      storedFile,
    );
  });

  it('returns the centralized stored file when its saved notice fails', async () => {
    const storedFile = {
      id: 'stored-file',
      name: 'ai-image-1.png',
      path: 'http://localhost/uploads/stored.png',
    };
    aiDefaults.textToImageResult.mockResolvedValue({
      multi: false,
      image: storedFile.path,
      images: [storedFile.path],
      storedFile,
    });
    notificationService.notifyGeneratedImageSaved.mockRejectedValue(
      new Error('notifications down'),
    );

    await expect(run()).resolves.toEqual({ id: storedFile.id, path: storedFile.path });
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });

  it('does not save a second copy when centralized storage is uncertain', async () => {
    aiDefaults.textToImageResult.mockResolvedValue({
      multi: false,
      image: 'https://cdn/img.png',
      images: ['https://cdn/img.png'],
      storageUncertain: true,
    });

    await expect(run()).rejects.toThrow('Generated image storage outcome could not be confirmed');
    expect(safeFetchMock).not.toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
    expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      'save-failed',
    );
  });

  it('decodes and saves an inline data:image/png;base64 result without calling safeFetch', async () => {
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const artifact = `data:image/png;base64,${bytes.toString('base64')}`;
    aiDefaults.textToImageResult.mockResolvedValue({
      multi: false,
      image: artifact,
      images: [artifact],
    });

    const res = await run();

    expect(safeFetchMock).not.toHaveBeenCalled();
    expect(res).toEqual({ id: 'file-1', path: '/uploads/x.png' });
    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(org.id, bytes.length);
    expect(writeBuffer).toHaveBeenCalledWith(bytes, 'image/png');
    expect(fileService.saveFile).toHaveBeenCalledWith(
      org.id,
      expect.stringMatching(/^generated-image-\d+\.png$/),
      '/uploads/x.png',
      expect.stringMatching(/^generated-image-\d+\.png$/),
      undefined,
      bytes.length,
      { saveAttemptKey: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    );
    expect(notificationService.notifyGeneratedImageSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      {
        id: 'file-1',
        name: 'generated-image-123.png',
        path: '/uploads/x.png',
      },
    );
    expect(notificationService.notifyGeneratedImageNotSaved).not.toHaveBeenCalled();
  });

  it('still downloads an https result through safeFetch', async () => {
    safeFetchMock.mockResolvedValue(okResponse());

    await expect(run()).resolves.toEqual({
      id: 'file-1',
      path: '/uploads/x.png',
    });

    expect(safeFetchMock).toHaveBeenCalledTimes(1);
    expect(safeFetchMock).toHaveBeenCalledWith('https://cdn/img.png');
    expect(writeBuffer).toHaveBeenCalledWith(Buffer.from([1, 2, 3]), 'image/png');
  });

  it('still returns the saved image when the saved notice fails', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    notificationService.notifyGeneratedImageSaved.mockRejectedValue(
      new Error('notifications down'),
    );

    await expect(run()).resolves.toEqual({
      id: 'file-1',
      path: '/uploads/x.png',
    });

    expect(notificationService.notifyGeneratedImageSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      {
        id: 'file-1',
        name: 'generated-image-123.png',
        path: '/uploads/x.png',
      },
    );
  });

  it('checks storage admission before writing and records the real byte count', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    const events: string[] = [];
    storageService.assertWithinQuota.mockImplementation(async () => {
      events.push('quota');
    });
    writeBuffer.mockImplementation(async () => {
      events.push('write');
      return '/uploads/x.png';
    });
    fileService.saveFile.mockImplementation(async () => {
      events.push('save');
      return { id: 'file-1', path: '/uploads/x.png' };
    });

    await run();

    expect(events).toEqual(['quota', 'write', 'save']);
  });

  it('refuses an over-quota image before writing and leaves a requester record', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    storageService.assertWithinQuota.mockRejectedValue(
      new HttpException('Hosted storage limit reached', 402),
    );

    await expect(run()).rejects.toThrow('Hosted storage limit reached');

    expect(writeBuffer).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
    expect(removeFile).not.toHaveBeenCalled();
    expect(notificationService.notifyGeneratedImageSaved).not.toHaveBeenCalled();
    expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      'storage-quota',
    );
  });

  it('removes the written object and leaves a requester record when the row save fails', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    const saveError = new Error('db down');
    fileService.saveFile.mockRejectedValue(saveError);

    await expect(run()).rejects.toBe(saveError);

    const saveAttemptKey = fileService.saveFile.mock.calls[0][6].saveAttemptKey;
    expect(fileService.findBySaveAttemptKey).toHaveBeenCalledWith(org.id, saveAttemptKey);
    expect(removeFile).toHaveBeenCalledWith('/uploads/x.png');
    expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      'save-failed',
    );
  });

  it('returns the committed row and keeps the object when saveFile rejects after commit', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    fileService.saveFile.mockRejectedValue(new Error('response lost after commit'));
    fileService.findBySaveAttemptKey.mockResolvedValue({
      id: 'file-committed',
      name: 'generated-image-123.png',
      path: '/uploads/x.png',
    });

    await expect(run()).resolves.toEqual({
      id: 'file-committed',
      path: '/uploads/x.png',
    });

    const saveAttemptKey = fileService.saveFile.mock.calls[0][6].saveAttemptKey;
    expect(fileService.findBySaveAttemptKey).toHaveBeenCalledWith(org.id, saveAttemptKey);
    expect(removeFile).not.toHaveBeenCalled();
    expect(notificationService.notifyGeneratedImageSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      {
        id: 'file-committed',
        name: 'generated-image-123.png',
        path: '/uploads/x.png',
      },
    );
    expect(notificationService.notifyGeneratedImageNotSaved).not.toHaveBeenCalled();
  });

  it('keeps the object when the reconciliation lookup is inconclusive', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    const saveError = new Error('db down');
    fileService.saveFile.mockRejectedValue(saveError);
    fileService.findBySaveAttemptKey.mockRejectedValue(new Error('lookup failed'));

    await expect(run()).rejects.toBe(saveError);

    expect(removeFile).not.toHaveBeenCalled();
    expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      'save-failed',
    );
  });

  it('still surfaces the save error when cleanup and the loss notice fail', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    const saveError = new Error('db down');
    fileService.saveFile.mockRejectedValue(saveError);
    removeFile.mockRejectedValue(new Error('storage down'));
    notificationService.notifyGeneratedImageNotSaved.mockRejectedValue(new Error('notifications down'));

    await expect(run()).rejects.toBe(saveError);
  });

  it('leaves a requester record when the paid download fails before any write', async () => {
    safeFetchMock.mockResolvedValue({ ok: false, status: 502, headers: { get: () => null } });

    await expect(run()).rejects.toThrow('Image download failed (502)');

    expect(writeBuffer).not.toHaveBeenCalled();
    expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      'download-failed',
    );
  });

  it('leaves a requester record when the paid download throws a network error', async () => {
    const networkError = new Error('socket hang up');
    safeFetchMock.mockRejectedValue(networkError);

    await expect(run()).rejects.toBe(networkError);

    expect(writeBuffer).not.toHaveBeenCalled();
    expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      'download-failed',
    );
  });

  it('does not leave a loss record when the provider never billed', async () => {
    aiDefaults.textToImageResult.mockRejectedValue(new Error('provider refused'));

    await expect(run()).rejects.toThrow('provider refused');

    expect(notificationService.notifyGeneratedImageNotSaved).not.toHaveBeenCalled();
  });

  it('denies write in headless mode before any spend', async () => {
    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'headless' },
      })
    ).rejects.toThrow('headless runs are read-only');
    expect(aiDefaults.textToImageResult).not.toHaveBeenCalled();
  });

  it('denies an mcp:read token', async () => {
    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'mcp', scopes: ['mcp:read'] },
      })
    ).rejects.toThrow('mcp:posts:write scope required');
    expect(aiDefaults.textToImageResult).not.toHaveBeenCalled();
  });

  it('rejects an oversized declared content-length before buffering', async () => {
    safeFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (k: string) =>
          k === 'content-length' ? String(600 * 1024 * 1024) : k === 'content-type' ? 'image/png' : null,
      },
      arrayBuffer: async () => {
        throw new Error('should not buffer');
      },
    });
    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow('exceeds the 512 MB limit');
    expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
      org.id,
      user.id,
      'download-failed',
    );
  });

  it.each([
    ['absent', undefined],
    ['false', '1'],
  ])(
    'aborts an over-cap %s content-length stream before buffering the whole body',
    async (_label, contentLength) => {
      // The mocked reader keeps its real byte accounting but trips at 250 bytes,
      // so this case cannot buffer anything close to the real 512 MB cap.
      capOverride.bytes = 250;
      const CHUNK = Buffer.alloc(100, 7);
      let produced = 0;
      async function* source() {
        for (let i = 0; i < 40; i++) {
          produced += CHUNK.length;
          yield CHUNK;
        }
      }
      const arrayBuffer = vi.fn();
      const headers = new Headers({ 'content-type': 'image/png' });
      if (contentLength !== undefined) {
        headers.set('content-length', contentLength);
      }
      const response = {
        ok: true,
        status: 200,
        headers,
        // hwm 1 keeps the fixture from eagerly buffering the whole generator.
        body: Readable.from(source(), { highWaterMark: 1 }),
        arrayBuffer,
      };
      safeFetchMock.mockResolvedValue(response);

      await expect(
        executeTool(tool, {
          inputData: { prompt: 'a cat' },
          organization: org,
          user,
          access: { mode: 'user' },
        })
      ).rejects.toThrow(MAX_IMAGE_ERROR);

      // The tool asks the shared reader for its real 512 MB cap.
      expect(readResponseCapped).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.anything(),
          arrayBuffer: expect.any(Function),
        }),
        MAX_IMAGE_BYTES,
        MAX_IMAGE_ERROR,
      );
      // The reader aborts within a chunk or two of the cap, never pulling the
      // whole body.
      expect(produced).toBeLessThanOrEqual(250 + 3 * CHUNK.length);
      expect(produced).toBeLessThan(40 * CHUNK.length);
      expect(arrayBuffer).not.toHaveBeenCalled();
      expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
      expect(fileService.saveFile).not.toHaveBeenCalled();
      expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
        org.id,
        user.id,
        'download-failed',
      );
    },
  );

  it('cancels a locked WHATWG stream cleanly when the cap is exceeded', async () => {
    capOverride.bytes = 250;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(100));
      },
      cancel() {
        cancelled = true;
      },
    });
    safeFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      body,
      arrayBuffer: vi.fn(),
    });

    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow(MAX_IMAGE_ERROR);

    // The async iterator's return() cancels the stream without calling
    // body.cancel() while it is locked.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });

  it('saves a chunked image with no content-length through the capped reader', async () => {
    const chunks = [Buffer.from([1, 2]), Buffer.from([3, 4])];
    const response = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: Readable.from(chunks, { highWaterMark: 1 }),
      arrayBuffer: vi.fn(async () => {
        throw new Error('should not buffer the whole body');
      }),
    };
    safeFetchMock.mockResolvedValue(response);

    const res = await executeTool(tool, {
      inputData: { prompt: 'a cat' },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(res).toEqual({ id: 'file-1', path: '/uploads/x.png' });
    expect(readResponseCapped).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.anything(),
        arrayBuffer: expect.any(Function),
      }),
      MAX_IMAGE_BYTES,
      MAX_IMAGE_ERROR,
    );
    expect(response.arrayBuffer).not.toHaveBeenCalled();
    expect(writeBuffer).toHaveBeenCalledWith(Buffer.from([1, 2, 3, 4]), 'image/png');
    expect(fileService.saveFile).toHaveBeenCalledWith(
      org.id,
      expect.stringMatching(/^generated-image-\d+\.png$/),
      '/uploads/x.png',
      expect.stringMatching(/^generated-image-\d+\.png$/),
      undefined,
      4,
      { saveAttemptKey: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    );
  });
});
