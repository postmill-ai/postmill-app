import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';

const {
  safeFetch,
  fromBuffer,
  readResponseCapped,
  checkUploadLimit,
  uploadFile,
  saveFile,
} = vi.hoisted(() => ({
  safeFetch: vi.fn(),
  fromBuffer: vi.fn(),
  readResponseCapped: vi.fn(),
  checkUploadLimit: vi.fn(),
  uploadFile: vi.fn(),
  saveFile: vi.fn(),
}));

vi.mock('@sentry/nestjs', () => ({ metrics: { count: vi.fn() } }));
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({ safeFetch }));
vi.mock('@postmill-ai/nestjs-libraries/upload/file-type.compat', () => ({ fromBuffer }));
vi.mock('@postmill-ai/nestjs-libraries/utils/capped-stream', () => ({ readResponseCapped }));
vi.mock('@postmill-ai/nestjs-libraries/upload/upload-limits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@postmill-ai/nestjs-libraries/upload/upload-limits')>();
  return {
    ...actual,
    UPLOAD_LIMITS: { ...actual.UPLOAD_LIMITS, maxBytes: 10 },
    checkUploadLimit,
  };
});

import { PublicIntegrationsController } from './public.integrations.controller';
import { UPLOAD_LIMITS } from '@postmill-ai/nestjs-libraries/upload/upload-limits';

const org = { id: 'org-1' } as any;
const bytes = Buffer.from('data');
const arrayBuffer = async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

const makeResponse = (contentLength?: string) => ({
  ok: true,
  headers: { get: vi.fn(() => contentLength ?? null) },
  body: { cancel: vi.fn().mockResolvedValue(undefined) },
  arrayBuffer: vi.fn(arrayBuffer),
});

const makeController = () => {
  const storageService = {
    getLocalAdapterForOrg: vi.fn().mockResolvedValue({ uploadFile }),
  };
  const fileService = { saveFile };
  const controller = new (PublicIntegrationsController as any)(
    {},
    {},
    fileService,
    {},
    {},
    {},
    storageService,
    {},
    {},
  );
  return { controller, storageService };
};

describe('PublicIntegrationsController upload limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fromBuffer.mockResolvedValue({ mime: 'image/png', ext: 'png' });
    readResponseCapped.mockResolvedValue(bytes);
    checkUploadLimit.mockReturnValue({ ok: true });
    uploadFile.mockResolvedValue({ originalname: 'upload.png', path: '/uploads/upload.png' });
    saveFile.mockResolvedValue({ id: 'file-1' });
  });

  it('caps multipart buffering with the configured global maximum', () => {
    const metadata = Reflect.getMetadata(
      INTERCEPTORS_METADATA,
      PublicIntegrationsController.prototype.uploadSimple,
    );
    const interceptor = new metadata[0]();

    expect(interceptor.multer.limits.fileSize).toBe(UPLOAD_LIMITS.maxBytes);
  });

  it('rejects an excessive Content-Length before reading the body', async () => {
    const response = makeResponse(String(UPLOAD_LIMITS.maxBytes + 1));
    safeFetch.mockResolvedValue(response);
    const { controller, storageService } = makeController();

    await expect(
      controller.uploadsFromUrl(org, { url: 'https://example.com/large.png' }),
    ).rejects.toMatchObject({ status: 400 });

    expect(response.arrayBuffer).not.toHaveBeenCalled();
    expect(response.body.cancel).toHaveBeenCalled();
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
  });

  it('does not persist when the capped body reader exceeds the global maximum', async () => {
    safeFetch.mockResolvedValue(makeResponse());
    readResponseCapped.mockImplementation(
      (_response, _maxBytes, reason) => Promise.reject(new Error(reason)),
    );
    const { controller, storageService } = makeController();

    await expect(
      controller.uploadsFromUrl(org, { url: 'https://example.com/chunked.png' }),
    ).rejects.toMatchObject({ status: 400 });

    expect(readResponseCapped).toHaveBeenCalledWith(
      expect.anything(),
      UPLOAD_LIMITS.maxBytes,
      expect.any(String),
    );
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
  });

  it('enforces the MIME-specific maximum before storage', async () => {
    safeFetch.mockResolvedValue(makeResponse());
    checkUploadLimit.mockReturnValue({ ok: false, reason: 'image too large' });
    const { controller, storageService } = makeController();

    await expect(
      controller.uploadsFromUrl(org, { url: 'https://example.com/large-image.png' }),
    ).rejects.toMatchObject({ status: 400 });

    expect(checkUploadLimit).toHaveBeenCalledWith({ size: bytes.length, mimetype: 'image/png' });
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
  });

  it('stores a valid upload after both size checks', async () => {
    safeFetch.mockResolvedValue(makeResponse());
    const { controller } = makeController();

    await expect(
      controller.uploadsFromUrl(org, { url: 'https://example.com/valid.png' }),
    ).resolves.toEqual({ id: 'file-1' });

    expect(readResponseCapped).toHaveBeenCalled();
    expect(checkUploadLimit).toHaveBeenCalledWith({ size: bytes.length, mimetype: 'image/png' });
    expect(uploadFile).toHaveBeenCalledWith(expect.objectContaining({ buffer: bytes }));
    expect(saveFile).toHaveBeenCalledWith('org-1', 'upload.png', '/uploads/upload.png');
  });
});
