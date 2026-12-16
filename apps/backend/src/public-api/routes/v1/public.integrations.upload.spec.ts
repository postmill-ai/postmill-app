import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import sharp from 'sharp';

const {
  safeFetch,
  fromBuffer,
  readResponseCapped,
  checkUploadLimit,
  uploadFile,
  removeFile,
  saveFile,
} = vi.hoisted(() => ({
  safeFetch: vi.fn(),
  fromBuffer: vi.fn(),
  readResponseCapped: vi.fn(),
  checkUploadLimit: vi.fn(),
  uploadFile: vi.fn(),
  removeFile: vi.fn(),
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
  const adapter = { uploadFile, removeFile };
  const storageService = {
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(adapter),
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
  return { controller, storageService, adapter };
};

const multipartFile = (size: number = bytes.length) => ({
  buffer: bytes,
  size,
  mimetype: 'image/png',
  originalname: 'photo.png',
  fieldname: 'file',
  encoding: '7bit',
});

describe('PublicIntegrationsController upload limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fromBuffer.mockResolvedValue({ mime: 'image/png', ext: 'png' });
    readResponseCapped.mockResolvedValue(bytes);
    checkUploadLimit.mockReturnValue({ ok: true });
    uploadFile.mockResolvedValue({ originalname: 'upload.png', path: '/uploads/upload.png' });
    removeFile.mockResolvedValue(undefined);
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
    expect(saveFile).toHaveBeenCalledWith(
      'org-1',
      'upload.png',
      '/uploads/upload.png',
      undefined,
      undefined,
      bytes.length,
    );
  });
});

describe('PublicIntegrationsController upload quota', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fromBuffer.mockResolvedValue({ mime: 'image/png', ext: 'png' });
    readResponseCapped.mockResolvedValue(bytes);
    checkUploadLimit.mockReturnValue({ ok: true });
    uploadFile.mockResolvedValue({ originalname: 'upload.png', path: '/uploads/upload.png' });
    removeFile.mockResolvedValue(undefined);
    saveFile.mockResolvedValue({ id: 'file-1' });
  });

  it('rejects an over-quota multipart upload before storing it', async () => {
    const { controller, storageService } = makeController();
    storageService.assertWithinQuota.mockRejectedValue(
      Object.assign(new Error('Hosted storage limit reached'), { status: 402 }),
    );

    await expect(
      controller.uploadSimple(org, multipartFile(2048) as any),
    ).rejects.toMatchObject({ status: 402 });

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', 2048);
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('meters the uploaded multipart bytes on the saved row', async () => {
    safeFetch.mockResolvedValue(makeResponse());
    const { controller, storageService } = makeController();

    await controller.uploadSimple(org, multipartFile(2048) as any);

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', 2048);
    expect(saveFile).toHaveBeenCalledWith(
      'org-1',
      'upload.png',
      '/uploads/upload.png',
      undefined,
      undefined,
      2048,
    );
  });

  it('rejects an over-quota URL import before storing it', async () => {
    safeFetch.mockResolvedValue(makeResponse());
    const { controller, storageService } = makeController();
    storageService.assertWithinQuota.mockRejectedValue(
      Object.assign(new Error('Hosted storage limit reached'), { status: 402 }),
    );

    await expect(
      controller.uploadsFromUrl(org, { url: 'https://example.com/valid.png' }),
    ).rejects.toMatchObject({ status: 402 });

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', bytes.length);
    expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('meters the fetched URL bytes on the saved row', async () => {
    safeFetch.mockResolvedValue(makeResponse());
    const { controller, storageService } = makeController();

    await controller.uploadsFromUrl(org, { url: 'https://example.com/valid.png' });

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', bytes.length);
    expect(saveFile).toHaveBeenCalledWith(
      'org-1',
      'upload.png',
      '/uploads/upload.png',
      undefined,
      undefined,
      bytes.length,
    );
  });

  it('removes the stored multipart object when saveFile fails after the write', async () => {
    const { controller, adapter } = makeController();
    const error = Object.assign(new Error('Hosted storage limit reached'), { status: 402 });
    saveFile.mockRejectedValue(error);

    await expect(
      controller.uploadSimple(org, multipartFile(2048) as any),
    ).rejects.toBe(error);

    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/upload.png');
  });

  it('removes the stored URL object when saveFile fails after the write', async () => {
    safeFetch.mockResolvedValue(makeResponse());
    const { controller, adapter } = makeController();
    const error = Object.assign(new Error('Hosted storage limit reached'), { status: 402 });
    saveFile.mockRejectedValue(error);

    await expect(
      controller.uploadsFromUrl(org, { url: 'https://example.com/valid.png' }),
    ).rejects.toBe(error);

    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/upload.png');
  });
});

describe('PublicIntegrationsController.uploadsFromUrl media allowlist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    safeFetch.mockResolvedValue(makeResponse());
    readResponseCapped.mockResolvedValue(bytes);
    checkUploadLimit.mockReturnValue({ ok: true });
    uploadFile.mockResolvedValue({ originalname: 'upload.png', path: '/uploads/upload.png' });
    removeFile.mockResolvedValue(undefined);
    saveFile.mockResolvedValue({ id: 'file-1' });
  });

  it.each([
    ['image/jpeg', 'jpg'],
    ['image/png', 'png'],
    ['image/gif', 'gif'],
    ['image/webp', 'webp'],
    ['video/mp4', 'mp4'],
  ])('accepts %s as a post attachment', async (mime, ext) => {
    fromBuffer.mockResolvedValue({ mime, ext });
    uploadFile.mockResolvedValue({
      originalname: `upload.${ext}`,
      path: `/uploads/upload.${ext}`,
    });
    const { controller, adapter } = makeController();

    const result = await controller.uploadsFromUrl(org, {
      url: `https://example.com/upload.${ext}`,
    });

    expect(adapter.uploadFile).toHaveBeenCalledWith(
      expect.objectContaining({ mimetype: mime }),
    );
    expect(saveFile).toHaveBeenCalledWith(
      'org-1',
      `upload.${ext}`,
      `/uploads/upload.${ext}`,
      undefined,
      undefined,
      bytes.length,
    );
    expect(result).toEqual({ id: 'file-1' });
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
    safeFetch.mockResolvedValue(makeResponse());
    readResponseCapped.mockResolvedValue(tiff);
    fromBuffer.mockResolvedValue({ mime: 'image/tiff', ext: 'tif' });
    const { controller, adapter } = makeController();

    const result = await controller.uploadsFromUrl(org, {
      url: 'https://example.com/upload.tif',
    });

    const uploaded = adapter.uploadFile.mock.calls[0][0];
    expect(uploaded.mimetype).toBe('image/png');
    expect(uploaded.originalname).toBe('upload.png');
    expect(uploaded.size).toBe(uploaded.buffer.length);
    expect(
      uploaded.buffer.subarray(0, 8),
    ).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(checkUploadLimit).toHaveBeenCalledWith(
      expect.objectContaining({ mimetype: 'image/png' }),
    );
    expect(saveFile).toHaveBeenCalledWith(
      'org-1',
      'upload.png',
      '/uploads/upload.png',
      undefined,
      undefined,
      uploaded.size,
    );
    expect(result).toEqual({ id: 'file-1' });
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
  ])('still rejects %s', async (mime, ext) => {
    fromBuffer.mockResolvedValue({ mime, ext });
    const { controller, adapter } = makeController();

    await expect(
      controller.uploadsFromUrl(org, { url: `https://example.com/file.${ext}` }),
    ).rejects.toMatchObject({ status: 400 });
    expect(adapter.uploadFile).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });
});
