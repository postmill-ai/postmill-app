import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'stream';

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
  let aiDefaults: { textToImage: ReturnType<typeof vi.fn> };
  let fileService: { saveFile: ReturnType<typeof vi.fn> };
  let writeBuffer: ReturnType<typeof vi.fn>;
  let removeFile: ReturnType<typeof vi.fn>;
  let storageService: {
    assertWithinQuota: ReturnType<typeof vi.fn>;
    getLocalAdapterForOrg: ReturnType<typeof vi.fn>;
  };
  let tool: GenerateImageTool;

  beforeEach(() => {
    vi.clearAllMocks();
    capOverride.bytes = undefined;
    safeFetchMock.mockReset();
    aiDefaults = { textToImage: vi.fn().mockResolvedValue('https://cdn/img.png') };
    fileService = { saveFile: vi.fn().mockResolvedValue({ id: 'file-1', path: '/uploads/x.png' }) };
    writeBuffer = vi.fn().mockResolvedValue('/uploads/x.png');
    removeFile = vi.fn().mockResolvedValue(undefined);
    storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }),
    };
    tool = new GenerateImageTool(aiDefaults as any, fileService as any, storageService as any);
  });

  const okResponse = () => ({
    ok: true,
    status: 200,
    headers: { get: (k: string) => (k === 'content-type' ? 'image/png' : null) },
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  });

  it('generates and saves an image in user mode', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    const res = await executeTool(tool, {
      inputData: { prompt: 'a cat' },
      organization: org,
      user,
      access: { mode: 'user' },
    });
    expect(aiDefaults.textToImage).toHaveBeenCalledWith(org.id, 'a cat');
    expect(res).toEqual({ id: 'file-1', path: '/uploads/x.png' });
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
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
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
    expect(aiDefaults.textToImage).not.toHaveBeenCalled();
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
    );
  });

  it('rejects an over-quota image before writing or saving it', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    storageService.assertWithinQuota.mockRejectedValueOnce(
      Object.assign(new Error('Hosted storage limit reached'), { status: 402 })
    );

    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'user' },
      })
    ).rejects.toMatchObject({ status: 402 });

    expect(writeBuffer).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });

  it('removes the stored object when the post-write save fails', async () => {
    safeFetchMock.mockResolvedValue(okResponse());
    fileService.saveFile.mockRejectedValueOnce(
      Object.assign(new Error('Hosted storage limit reached'), { status: 402 })
    );

    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'user' },
      })
    ).rejects.toMatchObject({ status: 402 });

    expect(removeFile).toHaveBeenCalledWith('/uploads/x.png');
  });
});
