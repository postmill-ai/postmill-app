import { describe, expect, it } from 'vitest';
import { ValidationPipe } from '@nestjs/common';
import { DetectFocalPointDto } from './detect-focal-point.dto';

/**
 * The Designer posts local upload URLs (FRONTEND_URL + '/uploads/...'), which
 * on the documented local default is http://localhost:4200/uploads/....
 * detectFocalPoint inlines those local uploads, so the global ValidationPipe
 * must not reject the bare localhost hostname before it runs.
 */
describe('DetectFocalPointDto imageUrl validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const metadata = {
    type: 'body' as const,
    metatype: DetectFocalPointDto,
  };

  it.each([
    'https://cdn.example.com/org-1/photo.jpg',
    'http://localhost:4200/uploads/org-1/photo.jpg',
  ])('accepts imageUrl %o through the ValidationPipe', async (imageUrl) => {
    await expect(pipe.transform({ imageUrl }, metadata)).resolves.toMatchObject({
      imageUrl,
    });
  });

  it.each([
    'javascript:alert(1)',
    '/uploads/org-1/photo.jpg',
    'not a url',
  ])('rejects invalid imageUrl %o through the ValidationPipe', async (imageUrl) => {
    await expect(pipe.transform({ imageUrl }, metadata)).rejects.toMatchObject({
      status: 400,
    });
  });
});
