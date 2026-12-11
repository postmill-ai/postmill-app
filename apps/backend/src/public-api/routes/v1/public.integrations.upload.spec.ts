import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/nestjs', () => ({ metrics: { count: vi.fn() } }));
// Mock the shim the controller imports so the sniffed MIME is deterministic.
vi.mock('@postmill-ai/nestjs-libraries/upload/file-type.compat', () => ({
  fromBuffer: vi.fn(),
}));
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: vi.fn(),
}));

import { HttpException } from '@nestjs/common';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { PublicIntegrationsController } from './public.integrations.controller';

const org = { id: 'org-1' } as any;

const makeController = (ext = 'mp4') => {
  const name = `upload.${ext}`;
  const path = `uploads/${name}`;
  const adapter = {
    uploadFile: vi.fn().mockResolvedValue({ originalname: name, path }),
  };
  const storageService = {
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(adapter),
  };
  const fileService = {
    saveFile: vi.fn().mockResolvedValue({ id: 'file-1', path }),
  };
  const ctrl = new (PublicIntegrationsController as any)(
    {}, // integrationService
    {}, // postsService
    fileService,
    {}, // notificationService
    {}, // integrationManager
    {}, // refreshIntegrationService
    storageService,
    {}, // aiDefaults
    {}, // aiMediaService
  );
  return { ctrl, adapter, fileService, name, path };
};

const stubDownload = () =>
  vi.mocked(safeFetch).mockResolvedValue({
    ok: true,
    arrayBuffer: async () => Buffer.from([1, 2, 3, 4]),
  } as any);

beforeEach(() => {
  vi.mocked(fromBuffer).mockReset();
  vi.mocked(safeFetch).mockReset();
});

describe('PublicIntegrationsController.uploadsFromUrl media allowlist', () => {
  it.each([
    ['image/jpeg', 'jpg'],
    ['image/png', 'png'],
    ['image/gif', 'gif'],
    ['image/webp', 'webp'],
    ['video/mp4', 'mp4'],
  ])('accepts %s as a post attachment', async (mime, ext) => {
    stubDownload();
    vi.mocked(fromBuffer).mockResolvedValue({ mime, ext });
    const { ctrl, adapter, fileService, name, path } = makeController(ext);

    const result = await ctrl.uploadsFromUrl(org, {
      url: `https://example.com/${name}`,
    });

    expect(adapter.uploadFile).toHaveBeenCalledWith(
      expect.objectContaining({ mimetype: mime })
    );
    expect(fileService.saveFile).toHaveBeenCalledWith(org.id, name, path);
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
  ])('still rejects %s', async (mime, ext) => {
    stubDownload();
    vi.mocked(fromBuffer).mockResolvedValue({ mime, ext });
    const { ctrl, adapter, fileService } = makeController(ext);

    await expect(
      ctrl.uploadsFromUrl(org, { url: `https://example.com/file.${ext}` })
    ).rejects.toBeInstanceOf(HttpException);
    expect(adapter.uploadFile).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
  });
});
