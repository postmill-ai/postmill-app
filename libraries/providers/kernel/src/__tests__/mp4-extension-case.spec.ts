import { describe, it, expect } from 'vitest';
import { providerModules } from '@postmill-ai/backend/providers.generated';

/**
 * Post media validation accepts upper-case extensions, so every provider that
 * classifies video by a `.mp4` suffix must match case-insensitively too.
 * Otherwise `CLIP.MP4` passes the DTO and then fails (or goes out as an image)
 * at publish time.
 */

const fakeRuntime: any = {
  fetch: async () => ({
    ok: true,
    status: 200,
    json: async () => ({}),
    text: async () => '',
  }),
};

function socialProvider(providerId: string): any {
  const providerModule = providerModules.find(
    (m) =>
      m.manifest.domain === 'social' &&
      m.manifest.providerId === providerId &&
      m.manifest.version === 'v1',
  );
  expect(
    providerModule,
    `social/${providerId}@v1 module not registered`,
  ).toBeDefined();
  return providerModule!.create(fakeRuntime) as any;
}

const media = (path: string) => [{ path }];

describe('mp4 detection is case-insensitive', () => {
  it('YouTube accepts an upper-case .MP4 video', async () => {
    await expect(
      socialProvider('youtube').checkValidity([
        media('https://example.com/CLIP.MP4'),
      ]),
    ).resolves.toBe(true);
  });

  it('PeerTube accepts an upper-case .MP4 video', async () => {
    await expect(
      socialProvider('peertube').checkValidity([
        media('https://example.com/CLIP.MP4'),
      ]),
    ).resolves.toBe(true);
  });

  it('Pixelfed still rejects a video with an upper-case .MP4', async () => {
    await expect(
      socialProvider('pixelfed').checkValidity([
        media('https://example.com/CLIP.MP4'),
      ]),
    ).resolves.toBe('Pixelfed supports images only');
  });

  it('Google My Business still rejects a video with an upper-case .MP4', async () => {
    await expect(
      socialProvider('gmb').checkValidity(
        [media('https://example.com/CLIP.MP4')],
        {},
      ),
    ).resolves.toBe('Google My Business posts do not support video attachments');
  });
});
