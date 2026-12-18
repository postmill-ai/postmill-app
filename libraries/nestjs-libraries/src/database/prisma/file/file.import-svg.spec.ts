import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import sharp from 'sharp';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

import { FileService, nameMatchingMime } from './file.service';

const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">' +
    '<script>alert(1)</script><rect width="24" height="24" fill="#f00"/></svg>'
);

function svgResponse(contentType: string) {
  return new Response(SVG, { status: 200, headers: { 'content-type': contentType } });
}

function makeService(assertQuota = vi.fn().mockResolvedValue(undefined)) {
  const writeBuffer = vi.fn().mockResolvedValue('/uploads/org-1/licensed.png');
  const removeFile = vi.fn().mockResolvedValue(undefined);
  const saveGeneratedMedia = vi.fn().mockImplementation(async (_org, data) => ({ id: 'file-1', ...data }));
  const fileRepo = {
    saveGeneratedMedia,
    getFolderById: vi.fn().mockResolvedValue(null),
  };
  const storage = {
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
      adapter: { writeBuffer, removeFile },
      configId: null,
    }),
    assertWithinProviderQuota: assertQuota,
    normalizeStorageProviderId: vi
      .fn()
      .mockImplementation(async (_org: string, id: string | null) => id ?? null),
    withHostedStorageQuota: vi.fn().mockImplementation(async (_org, _bytes, write) => write()),
  };
  const service = new FileService(fileRepo as any, storage as any);
  return { service, writeBuffer, saveGeneratedMedia, assertQuota, removeFile };
}

beforeEach(() => mockSafeFetch.mockReset());

describe('FileService.importFromUrl — SVG licensed downloads', () => {
  it.each(['image/svg+xml', 'application/octet-stream'])(
    'rasterizes an SVG download (served as %s) to PNG when rasterizeSvg is set',
    async (contentType) => {
      mockSafeFetch.mockResolvedValue(svgResponse(contentType));
      const { service, writeBuffer, saveGeneratedMedia } = makeService();

      await service.importFromUrl('org-1', {
        url: 'https://cdn.magnific.example/licensed.svg',
        name: 'magnific-1.png',
        source: 'magnific',
        type: 'icon',
        rasterizeSvg: true,
      });

      const [stored, mime] = writeBuffer.mock.calls[0];
      expect(mime).toBe('image/png');
      const meta = await sharp(stored as Buffer).metadata();
      expect(meta.format).toBe('png');
      expect(meta.width).toBe(2048);
      expect((stored as Buffer).includes('<script>')).toBe(false);
      expect(saveGeneratedMedia.mock.calls[0][1]).toMatchObject({ type: 'image' });
    }
  );

  it('checks quota once, against the converted PNG bytes, and writes nothing when they exceed it', async () => {
    mockSafeFetch.mockResolvedValue(svgResponse('image/svg+xml'));
    // Remaining quota sits between the SVG size and the (much larger) PNG size.
    const remaining = SVG.length * 4;
    const assertQuota = vi.fn().mockImplementation(async (_a, _o, bytes: number) => {
      if (bytes > remaining) throw new HttpException('Storage quota exceeded', 413);
    });
    const { service, writeBuffer, saveGeneratedMedia } = makeService(assertQuota);

    const err = await service
      .importFromUrl('org-1', {
        url: 'https://cdn.example/licensed.svg',
        name: 'vecteezy-1.jpg',
        rasterizeSvg: true,
      })
      .catch((e) => e);

    expect((err as HttpException).getStatus()).toBe(413);
    expect(assertQuota).toHaveBeenCalledTimes(1);
    expect(assertQuota.mock.calls[0][2]).toBeGreaterThan(remaining);
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(saveGeneratedMedia).not.toHaveBeenCalled();
  });

  it('removes the written object when the guarded insert rejects', async () => {
    mockSafeFetch.mockResolvedValue(svgResponse('image/svg+xml'));
    const { service, saveGeneratedMedia, removeFile } = makeService();
    saveGeneratedMedia.mockRejectedValueOnce(
      new HttpException('Hosted storage limit reached', 402)
    );

    const err = await service
      .importFromUrl('org-1', {
        url: 'https://cdn.example/licensed.svg',
        name: 'vecteezy-1.png',
        rasterizeSvg: true,
      })
      .catch((e) => e);

    expect((err as HttpException).getStatus()).toBe(402);
    expect(removeFile).toHaveBeenCalledWith('/uploads/org-1/licensed.png');
  });

  it('renames the stored file to match the converted PNG', async () => {
    mockSafeFetch.mockResolvedValue(svgResponse('image/svg+xml'));
    const { service, saveGeneratedMedia, assertQuota } = makeService();

    await service.importFromUrl('org-1', {
      url: 'https://cdn.example/licensed.svg',
      name: 'vecteezy-1.jpg',
      rasterizeSvg: true,
    });

    expect(assertQuota).toHaveBeenCalledTimes(1);
    expect(saveGeneratedMedia.mock.calls[0][1].name).toBe('vecteezy-1.png');
  });

  it('nameMatchingMime swaps only a disagreeing known media extension', () => {
    expect(nameMatchingMime('a.jpg', 'image/png')).toBe('a.png');
    expect(nameMatchingMime('a.svg', 'image/png')).toBe('a.png');
    expect(nameMatchingMime('a.jpeg', 'image/jpeg')).toBe('a.jpeg');
    expect(nameMatchingMime('a.png', 'image/png')).toBe('a.png');
    expect(nameMatchingMime('scan.tiff', 'image/png')).toBe('scan.png');
    expect(nameMatchingMime('scan.png', 'image/tiff')).toBe('scan.tif');
    expect(nameMatchingMime('scan.png', 'image/bmp')).toBe('scan.bmp');
    expect(nameMatchingMime('Report v1.2', 'image/png')).toBe('Report v1.2');
    expect(nameMatchingMime('track', 'audio/mpeg')).toBe('track');
    expect(nameMatchingMime('clip.m4a', 'audio/mp4')).toBe('clip.m4a');
  });

  it('still rejects SVG with 415 for ordinary imports', async () => {
    mockSafeFetch.mockResolvedValue(svgResponse('image/svg+xml'));
    const { service, writeBuffer } = makeService();

    const err = await service
      .importFromUrl('org-1', { url: 'https://example.com/a.svg', name: 'a.svg' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(415);
    expect(writeBuffer).not.toHaveBeenCalled();
  });
});

describe('FileService.importFromUrl — TIFF imports', () => {
  it('converts TIFF to PNG, meters the PNG bytes, and stores its dimensions', async () => {
    const tiff = await sharp({
      create: {
        width: 37,
        height: 21,
        channels: 4,
        background: { r: 1, g: 2, b: 3, alpha: 1 },
      },
    })
      .tiff()
      .toBuffer();
    mockSafeFetch.mockResolvedValue(
      new Response(tiff, { status: 200, headers: { 'content-type': 'image/tiff' } })
    );
    const { service, writeBuffer, saveGeneratedMedia, assertQuota } = makeService();

    await service.importFromUrl('org-1', {
      url: 'https://example.com/scan.tif',
      name: 'scan.tif',
    });

    const [stored, mime] = writeBuffer.mock.calls[0];
    expect(mime).toBe('image/png');
    expect((stored as Buffer).subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
    expect(assertQuota).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      (stored as Buffer).length,
      null
    );
    expect(saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
      name: 'scan.png',
      type: 'image',
      fileSize: (stored as Buffer).length,
      metadata: expect.objectContaining({
        dimensions: { width: 37, height: 21 },
      }),
    }), undefined, expect.objectContaining({ flatKey: false }));
  });

  it('rejects an undecodable TIFF with the existing 415 response', async () => {
    mockSafeFetch.mockResolvedValue(
      new Response(Buffer.from('not a tiff'), {
        status: 200,
        headers: { 'content-type': 'image/tiff' },
      })
    );
    const { service, writeBuffer } = makeService();

    const err = await service
      .importFromUrl('org-1', { url: 'https://example.com/broken.tif', name: 'broken.tif' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(415);
    expect(writeBuffer).not.toHaveBeenCalled();
  });

  it('detects TIFF bytes even when the source labels them image/png', async () => {
    const tiff = await sharp({
      create: {
        width: 37,
        height: 21,
        channels: 4,
        background: { r: 4, g: 5, b: 6, alpha: 1 },
      },
    })
      .tiff()
      .toBuffer();
    mockSafeFetch.mockResolvedValue(
      new Response(tiff, { status: 200, headers: { 'content-type': 'image/png' } })
    );
    const { service, writeBuffer, saveGeneratedMedia } = makeService();

    await service.importFromUrl('org-1', {
      url: 'https://example.com/mislabeled.png',
      name: 'scan.tif',
    });

    const [stored, mime] = writeBuffer.mock.calls[0];
    expect(mime).toBe('image/png');
    expect((stored as Buffer).subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
    expect(saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
      name: 'scan.png',
      type: 'image',
      metadata: expect.objectContaining({
        dimensions: { width: 37, height: 21 },
      }),
    }), undefined, expect.objectContaining({ flatKey: false }));
  });
});
