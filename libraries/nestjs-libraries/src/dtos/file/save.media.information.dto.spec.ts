import { describe, expect, it } from 'vitest';
import { ValidationPipe } from '@nestjs/common';
import { SaveMediaInformationDto } from './save.media.information.dto';

/**
 * Media Settings resends the row's stored thumbnail verbatim when the user
 * saves alt text. Legacy publicUrl-less adapters persist provider-relative
 * references (`/<key>` from R2, a bare key from MediaLocker), so the global
 * ValidationPipe must let those reach FileService, which canonicalizes them.
 */
describe('SaveMediaInformationDto thumbnail validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const metadata = {
    type: 'body' as const,
    metatype: SaveMediaInformationDto,
  };
  const body = (thumbnail: unknown) => ({
    id: 'file-1',
    alt: 'Updated alt text',
    thumbnail,
    thumbnailTimestamp: 1250,
  });

  it.each([
    'https://cdn.example.com/org-1/thumb.jpg',
    'http://localhost:4200/uploads/org-1/thumb.jpg',
    '/thumbs/thumb.jpg',
    'thumbs/thumb.jpg',
    'legacy/thumb.jpg',
  ])('accepts thumbnail %o through the ValidationPipe', async (thumbnail) => {
    await expect(pipe.transform(body(thumbnail), metadata)).resolves.toMatchObject({
      thumbnail,
    });
  });

  it.each([
    'javascript:alert(1)',
    '%6aavascript:alert(1)',
    'javascript%3Aalert(1)',
    '%4Aavascript%3Aalert(1)',
    '//evil.example.com/thumb.jpg',
    '../secret.jpg',
    '/thumbs/../secret.jpg',
    '   ',
  ])('rejects invalid thumbnail %o through the ValidationPipe', async (thumbnail) => {
    await expect(pipe.transform(body(thumbnail), metadata)).rejects.toMatchObject({
      status: 400,
    });
  });

  it('accepts an omitted thumbnail', async () => {
    await expect(
      pipe.transform({ id: 'file-1', alt: '' }, metadata),
    ).resolves.toMatchObject({ id: 'file-1' });
  });
});
