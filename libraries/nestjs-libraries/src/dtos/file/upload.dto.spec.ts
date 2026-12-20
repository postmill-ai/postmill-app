import { describe, it, expect } from 'vitest';
import { ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UploadSimpleBodyDto } from './upload.simple.dto';
import { UploadServerBodyDto } from './upload.server.dto';
import { UploadDto } from './upload.dto';

/**
 * Multipart bodies are strings-only, so a client with no folder selected can
 * post the literal "undefined" (Uppy's XHRUpload appends meta fields verbatim).
 * That string passes @IsString() and then silently misses the folder lookup —
 * which also defeats per-folder storage-provider routing.
 */
describe.each([
  ['UploadSimpleBodyDto', UploadSimpleBodyDto],
  ['UploadServerBodyDto', UploadServerBodyDto],
])('%s folderId normalization', (_name, Dto) => {
  const transform = (folderId: unknown) =>
    plainToInstance(Dto as never, { folderId }) as { folderId?: string };

  it.each(['', 'undefined', 'null'])('maps %o to undefined', (input) => {
    expect(transform(input).folderId).toBeUndefined();
  });

  it('preserves a real folder id', () => {
    const dto = transform('4a1c9f2e-0000-4000-8000-000000000000');
    expect(dto.folderId).toBe('4a1c9f2e-0000-4000-8000-000000000000');
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it('passes validation when folderId is absent', () => {
    const dto = plainToInstance(Dto as never, {});
    expect(validateSync(dto as object)).toHaveLength(0);
  });
});

describe.each([
  ['UploadSimpleBodyDto', UploadSimpleBodyDto],
  ['UploadServerBodyDto', UploadServerBodyDto],
])('%s internal assets', (_name, Dto) => {
  it.each(['design-preview', 'design-asset'])('accepts the %s system-artifact stamp', (internal) => {
    const dto = plainToInstance(Dto as never, { internal });
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it('rejects arbitrary internal metadata stamps', () => {
    const dto = plainToInstance(Dto as never, { internal: 'user-content' });
    expect(validateSync(dto as object)).not.toHaveLength(0);
  });
});

describe.each([
  ['UploadSimpleBodyDto', UploadSimpleBodyDto],
  ['UploadServerBodyDto', UploadServerBodyDto],
])('%s source design metadata', (_name, Dto) => {
  it('accepts a design name up to 200 characters', () => {
    const dto = plainToInstance(Dto as never, { sourceDesignName: 'D'.repeat(200) });
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it('rejects names over 200 characters or of another type', () => {
    for (const sourceDesignName of ['D'.repeat(201), 42]) {
      const dto = plainToInstance(Dto as never, { sourceDesignName });
      expect(validateSync(dto as object)).not.toHaveLength(0);
    }
  });
});

describe('UploadServerBodyDto saveAttemptKey', () => {
  it('accepts a stable client-generated attempt identifier', () => {
    const dto = plainToInstance(UploadServerBodyDto, {
      saveAttemptKey: '5b0c0f0e-2e0c-4e55-9d6d-6a7c9c6e2f11',
    });
    expect(dto.saveAttemptKey).toBe('5b0c0f0e-2e0c-4e55-9d6d-6a7c9c6e2f11');
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it.each(['has space', 'slash/key', 'x'.repeat(129), 42])(
    'rejects invalid attempt key %o',
    (saveAttemptKey) => {
      const dto = plainToInstance(UploadServerBodyDto, { saveAttemptKey });
      expect(validateSync(dto as object)).not.toHaveLength(0);
    },
  );
});

describe('UploadSimpleBodyDto preventSave', () => {
  // Guards the sibling @Transform on the same DTO against collateral damage.
  it('coerces the multipart string "true"', () => {
    const dto = plainToInstance(UploadSimpleBodyDto, { preventSave: 'true' });
    expect(dto.preventSave).toBe(true);
  });

  it('coerces any other multipart string to false', () => {
    const dto = plainToInstance(UploadSimpleBodyDto, { preventSave: 'no' });
    expect(dto.preventSave).toBe(false);
  });
});

describe('UploadSimpleBodyDto voiceoverRecording', () => {
  it('coerces the multipart string "true"', () => {
    const dto = plainToInstance(UploadSimpleBodyDto, { voiceoverRecording: 'true' });
    expect(dto.voiceoverRecording).toBe(true);
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it('coerces any other multipart string to false', () => {
    const dto = plainToInstance(UploadSimpleBodyDto, { voiceoverRecording: 'no' });
    expect(dto.voiceoverRecording).toBe(false);
    expect(validateSync(dto as object)).toHaveLength(0);
  });
});


describe('UploadDto URL import validation', () => {
  // Mirror the global ValidationPipe so this proves the legacy public
  // /upload-from-url body reaches the controller for AVIF/BMP/TIFF URLs.
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const metadata = { type: 'body' as const, metatype: UploadDto };
  // A literal public IP keeps the SSRF validator DNS-free in unit tests.
  const urlFor = (filename: string) =>
    `https://93.184.216.34/${filename}`;

  it.each([
    'image.jpg',
    'image.png',
    'image.gif',
    'image.webp',
    'image.avif',
    'cover.BMP',
    'scan.tif',
    'scan.TIFF',
    'clip.mp4',
  ])('accepts %s through the ValidationPipe', async (filename) => {
    const body = { url: urlFor(filename) };
    await expect(pipe.transform(body, metadata)).resolves.toEqual(body);
  });

  it.each([
    'malware.exe',
    'image.svg',
    'document.pdf',
    'voice.mp3',
    'clip.webm',
    'clip.mov',
  ])('still rejects %s through the ValidationPipe', async (filename) => {
    await expect(
      pipe.transform({ url: urlFor(filename) }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe.each([
  ['UploadSimpleBodyDto', UploadSimpleBodyDto],
  ['UploadServerBodyDto', UploadServerBodyDto],
])('%s Designer export provenance', (_name, Dto) => {
  it('accepts a complete metadata triple', () => {
    const dto = plainToInstance(Dto as never, {
      designId: 'design-1',
      outputId: 'output-1',
      formatId: 'ig-portrait',
    });
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it.each([0, 1, 12])('accepts zero-based page %s from multipart data', (pageNumber) => {
    const dto = plainToInstance(Dto as never, { pageNumber: String(pageNumber) });
    expect(dto.pageNumber).toBe(pageNumber);
    expect(validateSync(dto as object)).toHaveLength(0);
  });

  it.each(['-1', '1.5', 'not-a-page'])('rejects invalid page %s', (pageNumber) => {
    const dto = plainToInstance(Dto as never, { pageNumber });
    expect(validateSync(dto as object)).not.toHaveLength(0);
  });

  it.each(['designId', 'outputId', 'formatId'])('rejects a non-string %s', (field) => {
    const dto = plainToInstance(Dto as never, { [field]: 42 });
    expect(validateSync(dto as object)).not.toHaveLength(0);
  });
});
