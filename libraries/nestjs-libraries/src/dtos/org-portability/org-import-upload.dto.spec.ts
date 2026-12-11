import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  IMPORT_CHUNK_MAX_BASE64_LENGTH,
  ImportChunkDto,
} from './org-import-upload.dto';

// Mirror the global pipe in apps/backend/src/main.ts so these cases exercise
// the same whitelist/forbidNonWhitelisted/transform path as production.
const pipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});

const meta = { type: 'body' as const, metatype: ImportChunkDto };
const transform = (data: string, offset = 0) =>
  pipe.transform({ offset, data }, meta);

// 12 MiB of base64 alphabet characters — the upper bound the DTO accepts.
const MAX_CHUNK = 'A'.repeat(IMPORT_CHUNK_MAX_BASE64_LENGTH);

describe('ImportChunkDto base64 validation', () => {
  it('accepts a maximum-size valid chunk through the global pipe options', async () => {
    await expect(transform(MAX_CHUNK)).resolves.toMatchObject({
      offset: 0,
      data: MAX_CHUNK,
    });
  });

  it('accepts canonical padded payloads', async () => {
    await expect(transform('Zg==')).resolves.toMatchObject({ data: 'Zg==' });
    await expect(transform('Zm8=')).resolves.toMatchObject({ data: 'Zm8=' });
  });

  it('rejects a maximum-size chunk containing one invalid character as a 400', async () => {
    const invalid = `${'A'.repeat(IMPORT_CHUNK_MAX_BASE64_LENGTH - 1)}!`;

    await expect(transform(invalid)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an over-length chunk as a 400', async () => {
    const oversized = 'A'.repeat(IMPORT_CHUNK_MAX_BASE64_LENGTH + 4);

    await expect(transform(oversized)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a length that is not a multiple of four', async () => {
    await expect(transform('AAA')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects invalid padding and interior padding', async () => {
    await expect(transform('A===')).rejects.toBeInstanceOf(BadRequestException);
    await expect(transform('AA=A')).rejects.toBeInstanceOf(BadRequestException);
  });
});
