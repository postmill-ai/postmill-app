import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

const stubDownload = () =>
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': '4' }),
      arrayBuffer: async () => Buffer.from([1, 2, 3, 4]),
    })
  );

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

  it.each([
    ['application/x-msdownload', 'exe'],
    ['application/pdf', 'pdf'],
    ['audio/mpeg', 'mp3'],
    ['image/svg+xml', 'svg'],
    ['video/webm', 'webm'],
    ['video/quicktime', 'mov'],
    ['image/avif', 'avif'],
    ['image/bmp', 'bmp'],
    ['image/tiff', 'tiff'],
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
