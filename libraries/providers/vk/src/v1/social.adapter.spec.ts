import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { VkProvider } from './social.adapter';

class TestBadBodyError extends Error {
  constructor(
    public identifier: string,
    public json: string,
    public body: BodyInit,
    message = '',
    public status?: number,
  ) {
    super(message);
    this.name = 'BadBodyError';
  }
}

class TestRefreshTokenError extends Error {
  constructor(
    public identifier: string,
    public json: string,
    public body: BodyInit,
    message = '',
  ) {
    super(message);
    this.name = 'RefreshTokenError';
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
    RefreshTokenError: TestRefreshTokenError,
    BadBodyError: TestBadBodyError,
    timer: async () => undefined,
    sharp: vi.fn(),
    readOrFetch: async () => Buffer.from(''),
    safeFetch: mediaFetch as any,
  } as any);
});

const postDetails = (media: { path: string }[] = []) =>
  [
    {
      id: 'p1',
      message: 'Hello VK!',
      settings: {},
      media,
    },
  ] as any;

describe('VkProvider API errors returned in a 200 body', () => {
  it('fails the post instead of reporting an undefined id', async () => {
    vkFetch.mockResolvedValueOnce(
      jsonResponse({
        error: {
          error_code: 15,
          error_msg: 'Access denied: no permission to post on wall',
        },
      }),
    );

    const error = await new VkProvider()
      .post('123', 'tok', postDetails())
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('Access denied');
    expect(vkFetch).toHaveBeenCalledTimes(1);
  });

  it('raises RefreshTokenError when VK reports a revoked/expired token (code 5)', async () => {
    vkFetch.mockResolvedValueOnce(
      jsonResponse({
        error: {
          error_code: 5,
          error_msg: 'User authorization failed: invalid access_token.',
        },
      }),
    );

    const error = await new VkProvider()
      .post('123', 'tok', postDetails())
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestRefreshTokenError);
    expect(error).not.toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('User authorization failed');
  });

  it.each([27, 28, 1114, 1116, 1117])(
    'maps other VK token error code %i to RefreshTokenError',
    async (errorCode) => {
      vkFetch.mockResolvedValueOnce(
        jsonResponse({
          error: { error_code: errorCode, error_msg: 'Token is not valid' },
        }),
      );

      const error = await new VkProvider()
        .post('123', 'tok', postDetails())
        .catch((err) => err);

      expect(error).toBeInstanceOf(TestRefreshTokenError);
      expect(error).not.toBeInstanceOf(TestBadBodyError);
      expect(error.message).toContain('Token is not valid');
    },
  );

  it('keeps flood control retriable', async () => {
    vkFetch.mockResolvedValueOnce(
      jsonResponse({ error: { error_code: 9, error_msg: 'Flood control' } }),
    );

    const error = await new VkProvider()
      .post('123', 'tok', postDetails())
      .catch((err) => err);

    // A plain Error is retried by Inngest; BadBodyError would stop the job.
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('Flood control');
  });

  it('fails the post when VK returns no post id', async () => {
    vkFetch.mockResolvedValueOnce(jsonResponse({ response: {} }));

    const error = await new VkProvider()
      .post('123', 'tok', postDetails())
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('post id');
  });

  it('fails the comment when VK returns an error body', async () => {
    vkFetch.mockResolvedValueOnce(
      jsonResponse({
        error: {
          error_code: 214,
          error_msg: 'Access to adding comment denied',
        },
      }),
    );

    const error = await new VkProvider()
      .comment('123', 'post-456', undefined, 'tok', postDetails(), {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('Access to adding comment denied');
  });

  it('fails the post when the upload-server lookup returns an error body', async () => {
    vkFetch.mockResolvedValueOnce(
      jsonResponse({ error: { error_code: 15, error_msg: 'Access denied' } }),
    );

    const error = await new VkProvider()
      .post('123', 'tok', postDetails([{ path: 'https://ex.com/img.jpg' }]))
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('Access denied');
    expect(vkFetch).toHaveBeenCalledTimes(1);
    expect(mediaFetch).not.toHaveBeenCalled();
  });

  it('keeps a flood-control failure on the upload retriable', async () => {
    vkFetch
      .mockResolvedValueOnce(
        jsonResponse({
          response: { upload_url: 'https://upload.vk.com/photo' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          error: { error_code: 6, error_msg: 'Too many requests' },
        }),
      );

    const error = await new VkProvider()
      .post('123', 'tok', postDetails([{ path: 'https://ex.com/img.jpg' }]))
      .catch((err) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TestBadBodyError);
    expect(error.message).toContain('Too many requests');
  });
});

describe('VkProvider.uploadMedia', () => {
  it('uploads a query-string image with its real filename and MIME type', async () => {
    mediaFetch.mockResolvedValue(new Response(Buffer.from('png-bytes')));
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
