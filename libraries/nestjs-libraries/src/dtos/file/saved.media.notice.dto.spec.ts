import { describe, expect, it } from 'vitest';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { SavedMediaNoticeDto } from './saved.media.notice.dto';

// Mirror the global ValidationPipe options so these tests prove the DTO behaves
// under transform + whitelist + forbidNonWhitelisted.
const pipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});
const meta = { type: 'body' as const, metatype: SavedMediaNoticeDto };

describe('SavedMediaNoticeDto', () => {
  it('accepts a late-saved batch larger than 50 files', async () => {
    const fileIds = Array.from({ length: 51 }, (_, i) => `file-${i + 1}`);
    await expect(pipe.transform({ fileIds }, meta)).resolves.toMatchObject({
      fileIds,
    });
  });

  it('rejects an empty fileIds array', async () => {
    await expect(pipe.transform({ fileIds: [] }, meta)).rejects.toThrow(
      BadRequestException
    );
  });

  it('rejects non-string file ids', async () => {
    await expect(
      pipe.transform({ fileIds: ['file-1', 42] }, meta)
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects unknown body fields', async () => {
    await expect(
      pipe.transform({ fileIds: ['file-1'], unexpected: true }, meta)
    ).rejects.toThrow(BadRequestException);
  });
});
