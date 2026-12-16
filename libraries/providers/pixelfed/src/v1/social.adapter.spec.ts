import { describe, it, expect } from 'vitest';

import { PixelfedProvider } from './social.adapter';

describe('PixelfedProvider media validation', () => {
  const provider = new PixelfedProvider();

  it.each([
    'https://host/clip.mp4?x=1',
    'https://host/CLIP.MP4',
  ])('rejects %s as a video', async (path) => {
    expect(await provider.checkValidity([[{ path }]])).toBe(
      'Pixelfed supports images only'
    );
  });

  it('accepts an image whose query string mentions mp4', async () => {
    expect(
      await provider.checkValidity([
        [{ path: 'https://host/picture.png?next=clip.mp4' }],
      ])
    ).toBe(true);
  });
});
