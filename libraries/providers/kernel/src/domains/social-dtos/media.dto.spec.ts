import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { MediaDto } from './media.dto';

const validateMedia = (input: Record<string, unknown>) =>
  validate(plainToInstance(MediaDto, input), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

const validMedia = {
  id: 'media-1',
  path: 'https://example.com/image.jpg',
};

describe('MediaDto dimensions', () => {
  it('accepts optional positive dimensions', async () => {
    await expect(
      validateMedia({ ...validMedia, width: 1080, height: 1350 })
    ).resolves.toEqual([]);
  });

  it('keeps legacy media without dimensions valid', async () => {
    await expect(validateMedia(validMedia)).resolves.toEqual([]);
  });

  it.each([
    { width: 0, height: 1350 },
    { width: 1080, height: -1 },
    { width: Number.NaN, height: 1350 },
    { width: '1080', height: 1350 },
  ])('rejects invalid dimensions: %o', async (dimensions) => {
    const errors = await validateMedia({ ...validMedia, ...dimensions });
    expect(errors.length).toBeGreaterThan(0);
  });
});
