import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { VkProvider } from './social.adapter';

class TestBadBodyError extends Error {
  constructor(
    public identifier: string,
    public json: string,
    public body: BodyInit,
    message = '',
    public status?: number
  ) {
    super(message);
    this.name = 'BadBodyError';
  }
}

const jsonResponse = (body: any, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(8),
  }) as any;

const videoPost = () =>
  [
    {
      id: 'p1',
      message: 'Video post',
      settings: {},
      media: [{ path: 'https://ex.com/video.mp4' }],
    },
  ] as any;

let vkFetch: ReturnType<typeof vi.fn>;
let mediaFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vkFetch = vi.fn();
  mediaFetch = vi.fn().mockResolvedValue(jsonResponse({}));

  setSocialFetchPorts({
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: {},
    isSafePublicHttpsUrl: async () => true,
    undiciFetch: vkFetch as any,
    RefreshTokenError: class extends Error {},
    BadBodyError: TestBadBodyError,
    timer: async () => undefined,
    sharp: vi.fn(),
    readOrFetch: async () => Buffer.from(''),
    safeFetch: mediaFetch as any,
  } as any);
});

describe('VkProvider video upload', () => {
  it('uploads the video as video_file, not photo', async () => {
    vkFetch
      .mockResolvedValueOnce(
        jsonResponse({
          response: {
            video_id: 'vid-123',
            upload_url: 'https://upload.vk.com/video',
          },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({ video_id: 'vid-123', owner_id: 123 })
      )
      .mockResolvedValueOnce(jsonResponse({ response: { post_id: 789 } }));

    const result = await new VkProvider().post('123', 'tok', videoPost());

    const uploadInit = vkFetch.mock.calls[1][1];
    const multipart = String(uploadInit.body);
    expect(multipart).toContain('name="video_file"');
    expect(multipart).not.toContain('name="photo"');
    expect(result[0].postId).toBe('789');
  });

  it('fails the post when the video upload returns an error body', async () => {
    vkFetch
      .mockResolvedValueOnce(
        jsonResponse({
          response: {
            video_id: 'vid-123',
            upload_url: 'https://upload.vk.com/video',
          },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: { error_code: 15, error_msg: 'Access denied' } })
      );

    const error = await new VkProvider()
      .post('123', 'tok', videoPost())
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('Access denied');
  });

  it('fails the post when the video upload returns no video id', async () => {
    vkFetch
      .mockResolvedValueOnce(
        jsonResponse({
          response: {
            video_id: 'vid-123',
            upload_url: 'https://upload.vk.com/video',
          },
        })
      )
      .mockResolvedValueOnce(jsonResponse({}));

    const error = await new VkProvider()
      .post('123', 'tok', videoPost())
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('video id');
  });
});
