import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import sharp from 'sharp';

const safeFetchMock = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => safeFetchMock(...args),
}));

import { UploadFromUrlTool } from './upload.from.url.tool';
import { executeTool, makeOrganization, makeUser } from './__tests__/tool-test.harness';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const makeTiff = () =>
  sharp({
    create: {
      width: 37,
      height: 21,
      channels: 4,
      background: { r: 10, g: 20, b: 30, alpha: 1 },
    },
  })
    .tiff()
    .toBuffer();

const makeResponse = (buffer: Buffer) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
});

describe('UploadFromUrlTool TIFF handling', () => {
  const org = makeOrganization();
  const user = makeUser();
  const access = { mode: 'user' };
  let uploadFile: ReturnType<typeof vi.fn>;
  let assertWithinQuota: ReturnType<typeof vi.fn>;
  let fileService: { saveFile: ReturnType<typeof vi.fn> };
  let storageService: {
    getLocalAdapterForOrg: ReturnType<typeof vi.fn>;
    assertWithinQuota: ReturnType<typeof vi.fn>;
  };
  let tool: UploadFromUrlTool;

  beforeEach(() => {
    safeFetchMock.mockReset();
    uploadFile = vi.fn(async (file: any) => ({
      originalname: file.originalname,
      path: '/uploads/org-test-1/upload.png',
    }));
    assertWithinQuota = vi.fn().mockResolvedValue(undefined);
    fileService = {
      saveFile: vi.fn().mockResolvedValue({ id: 'file-1', path: '/uploads/org-test-1/upload.png' }),
    };
    storageService = {
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({ uploadFile }),
      assertWithinQuota,
    };
    tool = new UploadFromUrlTool(fileService as any, storageService as any);
  });

  it('uploads a TIFF as PNG bytes and a .png name', async () => {
    const tiff = await makeTiff();
    safeFetchMock.mockResolvedValue(makeResponse(tiff));

    const result = await executeTool(tool, {
      inputData: { url: 'https://example.com/scan.tif' },
      organization: org,
      user,
      access,
    });

    expect(uploadFile).toHaveBeenCalledTimes(1);
    const file = uploadFile.mock.calls[0][0];
    expect(file.mimetype).toBe('image/png');
    expect(file.originalname).toBe('upload.png');
    expect(file.size).toBe(file.buffer.length);
    expect(file.buffer.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(assertWithinQuota).toHaveBeenCalledWith(org.id, file.size);
    expect(fileService.saveFile).toHaveBeenCalledWith(
      org.id,
      'upload.png',
      '/uploads/org-test-1/upload.png',
      undefined,
      undefined,
      file.size
    );
    expect(result).toEqual({ id: 'file-1', path: '/uploads/org-test-1/upload.png' });
  });

  it('rejects an undecodable TIFF before storing anything', async () => {
    safeFetchMock.mockResolvedValue(
      makeResponse(Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.alloc(16)]))
    );

    await expect(executeTool(tool, {
      inputData: { url: 'https://example.com/broken.tif' },
      organization: org,
      user,
      access,
    })).rejects.toThrow('Unsupported file type.');

    expect(uploadFile).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });
});
