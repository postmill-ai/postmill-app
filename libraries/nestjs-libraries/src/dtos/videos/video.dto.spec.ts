import { ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { VIDEO_GENERATION_TYPES, VideoDto } from './video.dto';

// Mirror the global ValidationPipe options (apps/backend/src/main.ts) so these
// tests prove what an HTTP caller actually gets.
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

function transform(body: Record<string, unknown>) {
  return pipe.transform(body, { type: 'body', metatype: VideoDto });
}

describe('VideoDto type contract', () => {
  it.each(VIDEO_GENERATION_TYPES)(
    'accepts the documented type %s',
    async (type) => {
      const result = await transform({
        type,
        output: 'vertical',
        customParams: { prompt: 'a cat' },
      });
      expect(result.type).toBe(type);
    },
  );

  it.each([
    ['text-to-vidoe'],
    [''],
    ['Text-to-Video'],
    ['text_to_video'],
    ['image'],
  ])('rejects the unsupported type %j', async (type) => {
    await expect(
      transform({
        type,
        output: 'vertical',
        customParams: { prompt: 'Launch announcement' },
      }),
    ).rejects.toThrow();
  });

  it('rejects a missing type', async () => {
    await expect(transform({ output: 'vertical' })).rejects.toThrow();
  });
});
