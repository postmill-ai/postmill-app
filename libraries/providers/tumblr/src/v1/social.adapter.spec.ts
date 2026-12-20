import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';

import { TumblrProvider } from './social.adapter';

const safeFetchMock = vi.fn();

setSocialFetchPorts({
  safeFetch: safeFetchMock,
  undiciFetch: vi.fn(),
  ssrfSafeDispatcher: {},
  getVpnDispatcher: () => undefined,
  isSafePublicHttpsUrl: async () => true,
  RefreshTokenError: class extends Error {},
  BadBodyError: class extends Error {},
  timer: async () => undefined,
  sharp: vi.fn(),
  readOrFetch: async () => Buffer.from(''),
} as any);

const postDetails = (path: string) =>
  [
    {
      id: 'post-1',
      message: '',
      settings: {},
      media: [{ path }],
    },
  ] as any;

describe('TumblrProvider media classification', () => {
  let provider: TumblrProvider;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new TumblrProvider();
    fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue({
      json: async () => ({ response: { id_string: '42' } }),
    });
    safeFetchMock.mockResolvedValue({
      blob: async () => new Blob(['pixels'], { type: 'video/mp4' }),
    });
  });

  const publishedContent = () => {
    const init = (fetchSpy.mock.calls[0] as any[])[1];
    const form = init.body as FormData;
    return JSON.parse(String(form.get('json'))).content;
  };

  it.each([
    'https://host/clip.mp4?x=1',
    'https://host/CLIP.MP4',
  ])('classifies %s as a video block', async (path) => {
    await provider.post('blog.example', 'token', postDetails(path));

    expect(publishedContent()[0].type).toBe('video');
  });

  it('keeps a query string that only mentions mp4 from making an image a video', async () => {
    await provider.post(
      'blog.example',
      'token',
      postDetails('https://host/picture.png?next=clip.mp4')
    );

    expect(publishedContent()[0].type).toBe('image');
  });
});
