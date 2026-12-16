import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';

vi.mock('@postmill-ai/nestjs-libraries/upload/file-type.compat', () => ({
  fromBuffer: vi.fn(),
}));

import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { UploadFromUrlTool } from '../upload.from.url.tool';
import {
  executeTool,
  makeOrganization,
  makeUser,
} from './tool-test.harness';

const org = makeOrganization();
const user = makeUser();

const makeTool = (originalname = 'clip.mp4') => {
  const adapter = {
    uploadFile: vi
      .fn()
      .mockResolvedValue({ originalname, path: `uploads/${originalname}` }),
  };
  const storageService = {
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(adapter),
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
  };
  const saveFile = vi
    .fn()
    .mockResolvedValue({ id: 'file-1', path: `uploads/${originalname}` });
  const tool = new UploadFromUrlTool({ saveFile } as any, storageService as any);
  return { tool, adapter, saveFile };
};

const stubDownload = (body: Buffer = Buffer.from([1, 2, 3, 4])) =>
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': String(body.length) }),
      arrayBuffer: async () => body,
    })
  );

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(fromBuffer).mockReset();
});

describe('UploadFromUrlTool media allowlist', () => {
  it.each([
    ['image/jpeg', 'jpg'],
    ['image/png', 'png'],
    ['image/gif', 'gif'],
    ['image/webp', 'webp'],
    ['video/mp4', 'mp4'],
  ])('accepts %s as a post attachment', async (mime, ext) => {
    stubDownload();
    vi.mocked(fromBuffer).mockResolvedValue({ mime, ext });
    const name = `clip.${ext}`;
    const path = `uploads/${name}`;
    const { tool, adapter, saveFile } = makeTool(name);

    const result = await executeTool(tool, {
      inputData: { url: `https://example.com/${name}` },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(adapter.uploadFile).toHaveBeenCalledWith(
      expect.objectContaining({ mimetype: mime })
    );
    // Ignore the byte size argument #1291 adds; the identity and path must match.
    expect(saveFile.mock.calls[0].slice(0, 3)).toEqual([org.id, name, path]);
    expect(result).toEqual({ id: 'file-1', path });
  });

  it('converts a TIFF to PNG before storing it as a post attachment', async () => {
    const tiff = await sharp({
      create: {
        width: 4,
        height: 3,
        channels: 4,
        background: { r: 10, g: 20, b: 30, alpha: 1 },
      },
    })
      .tiff()
      .toBuffer();
    stubDownload(tiff);
    vi.mocked(fromBuffer).mockResolvedValue({ mime: 'image/tiff', ext: 'tif' });
    const { tool, adapter, saveFile } = makeTool('upload.png');

    const result = await executeTool(tool, {
      inputData: { url: 'https://example.com/scan.tif' },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    const uploaded = adapter.uploadFile.mock.calls[0][0];
    expect(uploaded.mimetype).toBe('image/png');
    expect(uploaded.originalname).toBe('upload.png');
    expect(uploaded.buffer.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(saveFile.mock.calls[0].slice(0, 3)).toEqual([
      org.id,
      'upload.png',
      'uploads/upload.png',
    ]);
    expect(result).toEqual({
      id: 'file-1',
      path: 'uploads/upload.png',
    });
  });

  it.each([
    ['application/x-msdownload', 'exe'],
    ['application/pdf', 'pdf'],
    ['audio/mpeg', 'mp3'],
    ['image/svg+xml', 'svg'],
    ['video/webm', 'webm'],
    ['video/quicktime', 'mov'],
    ['image/avif', 'avif'],
    ['image/bmp', 'bmp'],
  ])('still rejects %s (%s)', async (mime, ext) => {
    stubDownload();
    vi.mocked(fromBuffer).mockResolvedValue({ mime, ext });
    const { tool, adapter, saveFile } = makeTool(`file.${ext}`);

    await expect(
      executeTool(tool, {
        inputData: { url: `https://example.com/file.${ext}` },
        organization: org,
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow('Unsupported file type.');
    expect(adapter.uploadFile).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });
});
