import { ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { CreateAvatarVideoDto } from './create-avatar-video.dto';

const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

function transformScene(scene: Record<string, unknown>) {
  return pipe.transform(
    { scenes: [scene] },
    { type: 'body', metatype: CreateAvatarVideoDto },
  );
}

describe('CreateAvatarVideoDto v3 scene contract', () => {
  it.each([0.5, 1, 1.5])('accepts supported voice speed %s', async (speed) => {
    const result = await transformScene({
      avatarId: 'look-1',
      voiceId: 'voice-1',
      inputText: 'Hello',
      speed,
    });
    expect(result.scenes[0].speed).toBe(speed);
  });

  it.each([0.4, 1.6])('rejects out-of-range voice speed %s', async (speed) => {
    await expect(transformScene({
      avatarId: 'look-1',
      voiceId: 'voice-1',
      inputText: 'Hello',
      speed,
    })).rejects.toThrow();
  });

  it.each(['talkingPhotoId', 'avatarStyle', 'scale'])('rejects retired scene field %s', async (field) => {
    await expect(transformScene({
      avatarId: 'look-1',
      voiceId: 'voice-1',
      inputText: 'Hello',
      [field]: field === 'scale' ? 1 : 'legacy-value',
    })).rejects.toThrow();
  });
});
