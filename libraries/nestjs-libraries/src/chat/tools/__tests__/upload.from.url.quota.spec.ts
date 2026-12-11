import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { UploadFromUrlTool } from '../upload.from.url.tool';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { executeTool, makeOrganization, makeUser } from './tool-test.harness';

vi.mock('@postmill-ai/nestjs-libraries/upload/file-type.compat', () => ({
  fromBuffer: vi.fn(),
}));

describe('UploadFromUrlTool storage quota', () => {
  const org = makeOrganization();
  const user = makeUser();
  const BODY = Buffer.from('image-data');

  beforeEach(() => {
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'png', mime: 'image/png' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(BODY, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      )
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects an over-quota import before writing to the adapter', async () => {
    const storageService = {
      assertWithinQuota: vi
        .fn()
        .mockRejectedValue(
          new HttpException(
            'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
            402
          )
        ),
      getLocalAdapterForOrg: vi.fn(),
    };
    const fileService = { saveFile: vi.fn() };
    const tool = new UploadFromUrlTool(fileService as any, storageService as any);

    await expect(
      executeTool(tool, {
        inputData: { url: 'https://example.com/pic.png' },
        organization: org,
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow('Hosted storage limit reached');

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(
      org.id,
      BODY.length
    );
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });

  it('passes the downloaded byte length to saveFile', async () => {
    const uploadFile = vi.fn().mockResolvedValue({
      originalname: 'upload.png',
      path: 'https://cdn.example.com/upload.png',
    });
    const storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      getLocalAdapterForOrg: vi
        .fn()
        .mockResolvedValue({ uploadFile }),
    };
    const fileService = {
      saveFile: vi.fn().mockResolvedValue({
        id: 'file-1',
        path: 'https://cdn.example.com/upload.png',
      }),
    };
    const tool = new UploadFromUrlTool(fileService as any, storageService as any);

    const result = await executeTool(tool, {
      inputData: { url: 'https://example.com/pic.png' },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(
      org.id,
      BODY.length
    );
    expect(result).toMatchObject({
      id: 'file-1',
      path: 'https://cdn.example.com/upload.png',
    });
    expect(fileService.saveFile).toHaveBeenCalledWith(
      org.id,
      'upload.png',
      'https://cdn.example.com/upload.png',
      undefined,
      undefined,
      BODY.length
    );
  });

  it('removes the stored object when saveFile fails after the write', async () => {
    const uploadFile = vi.fn().mockResolvedValue({
      originalname: 'upload.png',
      path: 'https://cdn.example.com/upload.png',
    });
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      getLocalAdapterForOrg: vi
        .fn()
        .mockResolvedValue({ uploadFile, removeFile }),
    };
    const fileService = {
      saveFile: vi
        .fn()
        .mockRejectedValue(
          new HttpException(
            'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
            402
          )
        ),
    };
    const tool = new UploadFromUrlTool(fileService as any, storageService as any);

    await expect(
      executeTool(tool, {
        inputData: { url: 'https://example.com/pic.png' },
        organization: org,
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow('Hosted storage limit reached');

    expect(removeFile).toHaveBeenCalledWith(
      'https://cdn.example.com/upload.png'
    );
  });
});
