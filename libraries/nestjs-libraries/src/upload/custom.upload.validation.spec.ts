import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import sharp from 'sharp';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const makeTiff = (width = 37, height = 21) =>
  sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 10, g: 20, b: 30, alpha: 1 },
    },
  })
    .tiff()
    .toBuffer();

const makeOverPixelLimitTiff = async () => {
  const buffer = await makeTiff();
  const ifd = buffer.readUInt32LE(4);
  const entries = buffer.readUInt16LE(ifd);
  for (let i = 0; i < entries; i++) {
    const offset = ifd + 2 + i * 12;
    const tag = buffer.readUInt16LE(offset);
    if (tag === 256) buffer.writeUInt16LE(30_000, offset + 8);
    if (tag === 257) buffer.writeUInt16LE(30_000, offset + 8);
  }
  return buffer;
};

vi.mock('file-type', () => ({
  fromBuffer: vi.fn(),
  fromFile: vi.fn(),
}));

const mockUnlink = vi.hoisted(() => vi.fn());

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      unlink: mockUnlink,
    },
  };
});

import { CustomFileValidationPipe } from './custom.upload.validation';
import { fromBuffer, fromFile } from 'file-type';

describe('CustomFileValidationPipe', () => {
  let pipe: CustomFileValidationPipe;

  beforeEach(() => {
    vi.clearAllMocks();
    pipe = new CustomFileValidationPipe();
  });

  it('rejects non-file values', async () => {
    await expect(pipe.transform({ some: 'object' })).rejects.toThrow(BadRequestException);
  });

  it('rejects null/undefined values', async () => {
    await expect(pipe.transform(null)).rejects.toThrow(BadRequestException);
    await expect(pipe.transform(undefined)).rejects.toThrow(BadRequestException);
  });

  it('validates a valid file buffer', async () => {
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'png', mime: 'image/png' });

    const value = {
      buffer: Buffer.from('fake-png-data'),
      mimetype: 'image/png',
      fieldname: 'file',
      originalname: 'test.png',
      size: 1024,
    };

    const result = await pipe.transform(value);

    expect(result.mimetype).toBe('image/png');
    expect(result.originalname).toMatch(/\.png$/);
  });

  it('accepts a 49 MB PNG and rejects a 51 MB PNG with the default limits', async () => {
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'png', mime: 'image/png' });
    const value = (size: number) => ({
      buffer: Buffer.from('fake-png-data'),
      mimetype: 'image/png',
      fieldname: 'file',
      originalname: 'large-export.png',
      size,
    });

    await expect(pipe.transform(value(49 * 1024 * 1024))).resolves.toMatchObject({
      mimetype: 'image/png',
    });
    await expect(pipe.transform(value(51 * 1024 * 1024))).rejects.toThrow(
      `File size exceeds the maximum allowed size of ${50 * 1024 * 1024} bytes.`,
    );
  });

  it('converts a TIFF buffer to PNG before the upload is stored', async () => {
    const tiff = await makeTiff();
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'tif', mime: 'image/tiff' });

    const result = await pipe.transform({
      buffer: tiff,
      mimetype: 'image/tiff',
      fieldname: 'file',
      originalname: 'scan.tif',
      size: tiff.length,
    });

    expect(result.mimetype).toBe('image/png');
    expect(result.originalname).toBe('scan.png');
    expect(result.size).toBe(result.buffer.length);
    expect(result.buffer.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(await sharp(result.buffer).metadata()).toMatchObject({
      format: 'png',
      width: 37,
      height: 21,
    });
  });

  it('rewrites a disk-stored TIFF temp file to PNG', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'postmill-upload-tiff-'));
    const path = join(dir, 'scan.tif');
    try {
      const tiff = await makeTiff();
      await writeFile(path, tiff);
      vi.mocked(fromFile).mockResolvedValue({ ext: 'tif', mime: 'image/tiff' });

      const result = await pipe.transform({
        path,
        fieldname: 'file',
        originalname: 'scan.tif',
        size: tiff.length,
      });

      expect(result.mimetype).toBe('image/png');
      expect(result.originalname).toBe('scan.png');
      expect(result.size).toBe(result.buffer.length);
      expect((await readFile(path)).subarray(0, 8)).toEqual(PNG_SIGNATURE);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects a TIFF over the shared pixel limit with a 400', async () => {
    const tiff = await makeOverPixelLimitTiff();
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'tif', mime: 'image/tiff' });

    const error = await pipe.transform({
      buffer: tiff,
      mimetype: 'image/tiff',
      fieldname: 'file',
      originalname: 'huge.tif',
      size: tiff.length,
    }).catch((err) => err);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getStatus()).toBe(400);
  });

  it('accepts a PDF export and preserves the detected extension', async () => {
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'pdf', mime: 'application/pdf' });

    const value = {
      buffer: Buffer.from('%PDF-1.7'),
      mimetype: 'application/pdf',
      fieldname: 'file',
      originalname: 'Campaign.pdf',
      size: 1024,
    };

    const result = await pipe.transform(value);

    expect(result.mimetype).toBe('application/pdf');
    expect(result.originalname).toBe('Campaign.pdf');
  });

  it.each([
    ['txt', 'text/plain'],
    ['md', 'text/markdown'],
    ['csv', 'text/csv'],
    ['tsv', 'text/tab-separated-values'],
    ['json', 'application/json'],
  ] as const)('accepts a UTF-8 .%s document when sniffing returns no signature', async (extension, mime) => {
    vi.mocked(fromBuffer).mockResolvedValue(null);

    const result = await pipe.transform({
      buffer: Buffer.from('name,price\nCoffee,10'),
      mimetype: 'application/octet-stream',
      fieldname: 'file',
      originalname: `brief.${extension}`,
      size: 1024,
    });

    expect(result.mimetype).toBe(mime);
    expect(result.originalname).toBe(`brief.${extension}`);
  });

  it('rejects binary bytes with a text-document extension', async () => {
    vi.mocked(fromBuffer).mockResolvedValue(null);

    await expect(pipe.transform({
      buffer: Buffer.from([0, 1, 2, 3]),
      mimetype: 'text/plain',
      fieldname: 'file',
      originalname: 'payload.txt',
      size: 4,
    })).rejects.toThrow('Could not detect the file type.');
  });

  it('rejects a text-document path outside the temporary upload directory', async () => {
    vi.mocked(fromFile).mockResolvedValue(null);

    await expect(pipe.transform({
      path: '/etc/passwd',
      fieldname: 'file',
      originalname: 'payload.txt',
      size: 100,
    })).rejects.toThrow('Could not detect the file type.');
  });

  it('validates a valid file from path', async () => {
    vi.mocked(fromFile).mockResolvedValue({ ext: 'jpg', mime: 'image/jpeg' });

    const value = {
      path: '/tmp/test.jpg',
      fieldname: 'file',
      originalname: 'test.jpg',
      size: 2048,
    };

    const result = await pipe.transform(value);

    expect(result.mimetype).toBe('image/jpeg');
  });

  it('throws BadRequestException for unsupported mime type', async () => {
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'exe', mime: 'application/x-msdownload' });

    const value = {
      buffer: Buffer.from('fake-exe'),
      mimetype: 'application/x-msdownload',
      fieldname: 'file',
      originalname: 'virus.exe',
      size: 100,
    };

    await expect(pipe.transform(value)).rejects.toThrow(BadRequestException);
  });

  it('accepts a MediaRecorder webm/opus voiceover (detected as video/webm)', async () => {
    // file-type has no audio-only webm signature — an opus-in-webm recording
    // sniffs as video/webm, and both spellings are whitelisted.
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'webm', mime: 'video/webm' });

    const value = {
      buffer: Buffer.from('fake-webm'),
      mimetype: 'audio/webm;codecs=opus',
      fieldname: 'file',
      originalname: 'voiceover.webm',
      size: 512_000,
    };

    const result = await pipe.transform(value);

    expect(result.mimetype).toBe('video/webm');
    expect(result.originalname).toMatch(/\.webm$/);
  });

  it('accepts audio/webm when the detector sniffs it as such', async () => {
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'webm', mime: 'audio/webm' });

    const value = {
      buffer: Buffer.from('fake-webm-audio'),
      mimetype: 'audio/webm',
      fieldname: 'file',
      originalname: 'voiceover.webm',
      size: 512_000,
    };

    const result = await pipe.transform(value);

    expect(result.mimetype).toBe('audio/webm');
  });

  it('throws BadRequestException when detected is null', async () => {
    vi.mocked(fromBuffer).mockResolvedValue(null);

    const value = {
      buffer: Buffer.from('garbage'),
      mimetype: 'image/png',
      fieldname: 'file',
      originalname: 'test.png',
      size: 100,
    };

    await expect(pipe.transform(value)).rejects.toThrow('Could not detect the file type.');
  });

  it('cleans up temp file on validation error', async () => {
    vi.mocked(fromFile).mockRejectedValue(new Error('Corrupt file'));

    const tempPath = join(tmpdir(), 'uploads', 'badfile.jpg');
    const value = {
      path: tempPath,
      fieldname: 'file',
      originalname: 'badfile.jpg',
    };

    await expect(pipe.transform(value)).rejects.toThrow('Corrupt file');
    expect(mockUnlink).toHaveBeenCalledWith(tempPath);
  });

  it('does not unlink when value has no path on error', async () => {
    vi.mocked(fromBuffer).mockRejectedValue(new Error('Buffer error'));

    const value = {
      buffer: Buffer.from('data'),
      fieldname: 'file',
      originalname: 'test.png',
    };

    await expect(pipe.transform(value)).rejects.toThrow('Buffer error');
    expect(mockUnlink).not.toHaveBeenCalled();
  });
});
