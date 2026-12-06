import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { tmpdir } from 'os';
import { join } from 'path';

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
import { UPLOAD_LIMITS } from './upload-limits';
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

  it('allows a disk-spooled server upload to use the overall cap for images', async () => {
    vi.mocked(fromBuffer).mockResolvedValue({ ext: 'png', mime: 'image/png' });
    const value = {
      buffer: Buffer.from('fake-png-data'),
      mimetype: 'image/png',
      fieldname: 'file',
      originalname: 'large-export.png',
      size: 11 * 1024 * 1024,
    };

    await expect(pipe.transform(value)).rejects.toThrow('File size exceeds');
    const serverPipe = new CustomFileValidationPipe({
      ...UPLOAD_LIMITS,
      image: { maxBytes: UPLOAD_LIMITS.maxBytes },
    });
    await expect(serverPipe.transform(value)).resolves.toMatchObject({ mimetype: 'image/png' });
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
