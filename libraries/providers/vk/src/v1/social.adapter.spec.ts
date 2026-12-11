import { describe, it, expect, vi } from 'vitest';

// Keep the real kernel exports but make `safeFetch` an observable spy.
vi.mock('@postmill-ai/provider-kernel', async (orig) => {
  const actual: any = await orig();
  return { ...actual, safeFetch: vi.fn() };
});

import { safeFetch } from '@postmill-ai/provider-kernel';
import { VkProvider } from './social.adapter';

describe('VkProvider.uploadMedia', () => {
  it('uploads a query-string image with its real filename and MIME type', async () => {
    vi.mocked(safeFetch).mockResolvedValue(
      new Response(Buffer.from('png-bytes')) as any
    );
    const provider = new VkProvider();
    let uploadForm: FormData | undefined;
    (provider as any).fetch = vi.fn(async (url: string, init: any = {}) => {
      if (url.includes('photos.getWallUploadServer')) {
        return {
          json: async () => ({
            response: { upload_url: 'https://upload.vk.test/' },
          }),
        } as any;
      }
      if (url === 'https://upload.vk.test/') {
        uploadForm = init.body;
        return { json: async () => ({ photo: 'p', server: 's', hash: 'h' }) } as any;
      }
      return { json: async () => ({ response: [{ id: 'photo-1' }] }) } as any;
    });

    await (provider as any).uploadMedia('2', 'token', {
      media: [{ id: 'm1', path: 'https://host/pic.png?x=1' }],
    });

    const photo = uploadForm?.get('photo') as File;
    expect(photo.name).toBe('pic.png');
    expect(photo.type).toBe('image/png');
  });
});
