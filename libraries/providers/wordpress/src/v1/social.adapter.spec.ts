import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  setSocialFetchPorts,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import { WordpressProvider } from './social.adapter';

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

class TestRefreshTokenError extends Error {
  constructor(message = '') {
    super(message);
    this.name = 'RefreshTokenError';
  }
}

const encodeCallback = (payload: Record<string, string>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

beforeEach(() => {
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
      text: async () => '{}',
    })) as any,
    isSafePublicHttpsUrl: async () => true,
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: {},
    undiciFetch: vi.fn(),
    RefreshTokenError: TestRefreshTokenError,
    BadBodyError: TestBadBodyError,
    timer: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    sharp: vi.fn(),
    readOrFetch: vi.fn(),
  } as any);
});

describe('WordpressProvider.createComment', () => {
  const token = encodeCallback({
    domain: 'https://example.com',
    username: 'admin',
    password: 'secret',
  });

  it('posts a root comment with the post id and no parent field', async () => {
    const provider = new WordpressProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => ({ id: 42 }),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.createComment(
      'id',
      token,
      '123',
      'hello',
      { internalId: 'i', name: 'N', profile: 'p' } as any,
    );

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://example.com/wp-json/wp/v2/comments'
    );
    expect(fetchMock.mock.calls[0][2]).toBe('wordpress');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({ post: 123, content: 'hello' });
    expect(result.platformCommentId).toBe('42');
  });

  it('rejects a 2xx response without a valid comment id as a non-retryable ambiguous outcome', async () => {
    const provider = new WordpressProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({ success: true }),
    }));

    const err = await provider
      .createComment('id', token, '123', 'hello', {
        internalId: 'i',
        name: 'N',
        profile: 'p',
      } as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(err.message).toContain('Check WordPress before retrying');
  });

  it('rejects a 2xx response with a missing, empty, or invalid id', async () => {
    for (const id of [undefined, null, '', '   ', 0, 'undefined', 'abc']) {
      const provider = new WordpressProvider();
      (provider as any).fetch = vi.fn(async () => ({
        json: async () => ({ id }),
      }));

      const err = await provider
        .createComment('id', token, '123', 'hello', {
          internalId: 'i',
          name: 'N',
          profile: 'p',
        } as any)
        .catch((e) => e);

      expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
      expect(err.message).toContain('Check WordPress before retrying');
    }
  });

  it('rejects a malformed 2xx response as a non-retryable ambiguous outcome', async () => {
    const provider = new WordpressProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }));

    const err = await provider
      .createComment('id', token, '123', 'hello', {
        internalId: 'i',
        name: 'N',
        profile: 'p',
      } as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(err.message).toContain('Check WordPress before retrying');
  });

  it('converts a transport timeout after the POST into a non-retryable ambiguous outcome', async () => {
    const provider = new WordpressProvider();
    const timeout = Object.assign(new Error('The operation was aborted'), {
      name: 'TimeoutError',
    });
    (provider as any).fetch = vi.fn(async () => {
      throw timeout;
    });

    const err = await provider
      .createComment('id', token, '123', 'hello', {
        internalId: 'i',
        name: 'N',
        profile: 'p',
      } as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(err.message).toContain('Check WordPress before retrying');
  });

  it('converts an HTTP 5xx BadBodyError after the POST into ambiguous check-before-retrying guidance and preserves status', async () => {
    const provider = new WordpressProvider();
    const upstream = new TestBadBodyError(
      'wordpress',
      '{"error":"upstream"}',
      '{}',
      'Unknown Error',
      503,
    );
    (provider as any).fetch = vi.fn(async () => {
      throw upstream;
    });

    const err = await provider
      .createComment('id', token, '123', 'hello', {
        internalId: 'i',
        name: 'N',
        profile: 'p',
      } as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(err).not.toBe(upstream);
    expect(err.message).toContain('Check WordPress before retrying');
    expect(err.status).toBe(503);
  });

  it('propagates a definitive provider API rejection unchanged', async () => {
    const provider = new WordpressProvider();
    const rejection = new TestBadBodyError(
      'wordpress',
      '{"code":"rest_cannot_create"}',
      '{}',
      'The connect user has insufficient permissions to create posts',
      401
    );
    (provider as any).fetch = vi.fn(async () => {
      throw rejection;
    });

    const err = await provider
      .createComment('id', token, '123', 'hello', {
        internalId: 'i',
        name: 'N',
        profile: 'p',
      } as any)
      .catch((e) => e);

    expect(err).toBe(rejection);
    expect(err.message).toBe(
      'The connect user has insufficient permissions to create posts'
    );
  });

  it('propagates credential parsing errors before issuing a request', async () => {
    const provider = new WordpressProvider();
    const fetchMock = vi.fn();
    (provider as any).fetch = fetchMock;

    await expect(
      provider.createComment('id', 'bad-token', '123', 'hello', {
        internalId: 'i',
        name: 'N',
        profile: 'p',
      } as any)
    ).rejects.toThrow('Invalid credentials');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('WordpressProvider.replyToComment', () => {
  const token = encodeCallback({
    domain: 'https://example.com',
    username: 'admin',
    password: 'secret',
  });
  const integration = {
    internalId: 'i',
    name: 'N',
    profile: 'p',
    picture: 'pic',
  } as any;

  it('posts a nested reply and returns the normalized comment id', async () => {
    const provider = new WordpressProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => ({ id: 77 }),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.replyToComment(
      'id',
      token,
      '123',
      '55',
      'hello',
      integration
    );

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://example.com/wp-json/wp/v2/comments'
    );
    expect(fetchMock.mock.calls[0][2]).toBe('wordpress');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      post: 123,
      parent: 55,
      content: 'hello',
    });
    expect(result).toMatchObject({
      platformCommentId: '77',
      parentPlatformCommentId: '55',
    });
  });

  it('throws typed ambiguity for a nested reply whose 2xx response has no valid id', async () => {
    for (const id of [undefined, null, '', 'abc']) {
      const provider = new WordpressProvider();
      (provider as any).fetch = vi.fn(async () => ({
        json: async () => ({ id }),
      }));

      const err = await provider
        .replyToComment('id', token, '123', '55', 'hello', integration)
        .catch((e) => e);

      expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
      expect(err.message).toContain('Check WordPress before retrying');
    }
  });

  it('throws typed ambiguity for a nested reply with a malformed JSON response', async () => {
    const provider = new WordpressProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }));

    const err = await provider
      .replyToComment('id', token, '123', '55', 'hello', integration)
      .catch((e) => e);

    expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(err.message).toContain('Check WordPress before retrying');
  });

  it('converts a nested reply transport failure or 5xx into typed ambiguity preserving status', async () => {
    const timeoutProvider = new WordpressProvider();
    const timeout = Object.assign(new Error('The operation was aborted'), {
      name: 'TimeoutError',
    });
    (timeoutProvider as any).fetch = vi.fn(async () => {
      throw timeout;
    });
    const timeoutErr = await timeoutProvider
      .replyToComment('id', token, '123', '55', 'hello', integration)
      .catch((e) => e);
    expect(timeoutErr).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(timeoutErr.message).toContain('Check WordPress before retrying');

    const provider = new WordpressProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new TestBadBodyError(
        'wordpress',
        '{"error":"upstream"}',
        '{}',
        'Unknown Error',
        502
      );
    });
    const err = await provider
      .replyToComment('id', token, '123', '55', 'hello', integration)
      .catch((e) => e);
    expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(err.message).toContain('Check WordPress before retrying');
    expect(err.status).toBe(502);
  });

  it('preserves a definitive nested-reply provider rejection unchanged', async () => {
    const provider = new WordpressProvider();
    const rejection = new TestBadBodyError(
      'wordpress',
      '{"code":"rest_cannot_create"}',
      '{}',
      'The connect user has insufficient permissions to create posts',
      401
    );
    (provider as any).fetch = vi.fn(async () => {
      throw rejection;
    });

    await expect(
      provider.replyToComment('id', token, '123', '55', 'hello', integration)
    ).rejects.toBe(rejection);
  });

  it('propagates credential parsing errors before issuing a nested-reply request', async () => {
    const provider = new WordpressProvider();
    const fetchMock = vi.fn();
    (provider as any).fetch = fetchMock;

    await expect(
      provider.replyToComment('id', 'bad-token', '123', '55', 'hello', integration)
    ).rejects.toThrow('Invalid credentials');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('WordpressProvider.authenticate (S-10)', () => {
  it('accepts a valid HTTPS domain callback', async () => {
    const provider = new WordpressProvider();
    setSocialFetchPorts({
      safeFetch: vi.fn(async (url: string) => {
        expect(url).toBe('https://example.com/wp-json/wp/v2/users/me');
        return {
          ok: true,
          json: async () => ({
            id: 1,
            name: 'Admin',
            avatar_urls: { 96: 'https://example.com/avatar.png' },
          }),
        } as any;
      }),
      isSafePublicHttpsUrl: async () => true,
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: {},
      undiciFetch: vi.fn(),
      RefreshTokenError: Error,
      BadBodyError: Error,
      timer: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      sharp: vi.fn(),
      readOrFetch: vi.fn(),
    } as any);

    const result = await provider.authenticate({
      code: encodeCallback({
        domain: 'https://example.com',
        username: 'admin',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });

    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.name).toBe('Admin');
    expect(result.username).toBe('admin');
  });

  it('rejects http: domains', async () => {
    const provider = new WordpressProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        domain: 'http://example.com',
        username: 'admin',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects localhost', async () => {
    const provider = new WordpressProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        domain: 'https://localhost',
        username: 'admin',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects literal IP addresses', async () => {
    const provider = new WordpressProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        domain: 'https://192.168.1.1',
        username: 'admin',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new WordpressProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects missing required fields', async () => {
    const provider = new WordpressProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ domain: 'https://example.com' } as any),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });
});

describe('WordpressProvider.post (media filename)', () => {
  it('strips the query string from the Content-Disposition filename', async () => {
    const provider = new WordpressProvider();
    const calls: Array<{ url: string; init: any }> = [];
    (provider as any).fetch = vi.fn(async (url: string, init: any = {}) => {
      calls.push({ url, init });
      if (url === 'https://example.com/wp-json/wp/v2/media') {
        return { json: async () => ({ id: 12 }) } as any;
      }
      if (url === 'https://example.com/wp-json/wp/v2/posts') {
        return {
          json: async () => ({
            id: 34,
            link: 'https://example.com/post-34',
          }),
        } as any;
      }
      return {
        blob: async () => new Blob(['bytes'], { type: 'image/png' }),
      } as any;
    });

    const result = await provider.post(
      'p1',
      encodeCallback({
        domain: 'https://example.com',
        username: 'admin',
        password: 'secret',
      }),
      [
        {
          id: 'p1',
          message: 'hello',
          settings: {
            type: 'posts',
            title: 'Hello',
            main_image: { path: 'https://host/pic.png?x=1' },
          },
        },
      ] as any,
      {} as any
    );

    const upload = calls.find(
      (call) => call.url === 'https://example.com/wp-json/wp/v2/media'
    );
    expect(upload!.init.headers['Content-Disposition']).toBe(
      'attachment; filename="pic.png"'
    );
    expect(result[0].postId).toBe('34');
  });
});

describe('WordpressProvider comment likes capability', () => {
  it('advertises likes as unsupported and exposes no likeComment stub', () => {
    const provider = new WordpressProvider();

    expect(provider.commentsCapabilities).toEqual({
      read: true,
      reply: true,
      like: false,
    });
    expect((provider as any).likeComment).toBeUndefined();
  });
});

describe('WordpressProvider.fetchComments', () => {
  it('converts rendered HTML comment bodies to readable plain text', async () => {
    const provider = new WordpressProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => [
        {
          id: 11,
          parent: 0,
          author_name: 'Ada',
          content: {
            rendered:
              '<p>Hello <strong>world</strong></p>\n<p>Line &amp; two, <a href="https://example.com/full">read more</a></p>\n',
          },
          date: '2026-01-01T00:00:00Z',
        },
      ],
      headers: { get: () => '1' },
    })) as any;

    const result = await provider.fetchComments(
      'id',
      encodeCallback({
        domain: 'https://example.com',
        username: 'admin',
        password: 'secret',
      }),
      'post-id',
      undefined,
      {} as any
    );

    expect(result.comments[0].content).toBe(
      'Hello world\n\nLine & two, read more'
    );
    expect(result.comments[0].content).not.toContain('<');
  });
});

describe('WordpressProvider.replyToComment KAN-2529 regression', () => {
  const token = encodeCallback({
    domain: 'https://example.com',
    username: 'admin',
    password: 'secret',
  });
  const integration = {
    internalId: 'i',
    name: 'N',
    profile: 'p',
    picture: 'pic',
  } as any;

  it('accepts a positive numeric-string reply comment id', async () => {
    const provider = new WordpressProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({ id: ' 77 ' }),
    }));

    const result = await provider.replyToComment(
      'id',
      token,
      '123',
      '55',
      'hello',
      integration
    );

    expect(result.platformCommentId).toBe('77');
    expect(result.parentPlatformCommentId).toBe('55');
  });

  it('rejects a 2xx reply response with a missing or invalid comment id', async () => {
    for (const id of [
      undefined,
      null,
      '',
      '   ',
      0,
      '0',
      -1,
      1.5,
      'undefined',
      'abc',
    ]) {
      const provider = new WordpressProvider();
      (provider as any).fetch = vi.fn(async () => ({
        json: async () => ({ id }),
      }));

      const err = await provider
        .replyToComment('id', token, '123', '55', 'hello', integration)
        .catch((e) => e);

      expect(err).toBeInstanceOf(SocialCommentAmbiguousError);
      expect(err.message).toContain('Check WordPress before retrying');
      expect(err.retryable).toBe(false);
      expect(err.identifier).toBe('wordpress');
    }
  });

  it('propagates rate-limit errors unchanged', async () => {
    const provider = new WordpressProvider();
    const rateLimit = new SocialRateLimitError(
      'wordpress',
      429,
      'Too many requests'
    );
    (provider as any).fetch = vi.fn(async () => {
      throw rateLimit;
    });

    await expect(
      provider.replyToComment('id', token, '123', '55', 'hello', integration)
    ).rejects.toBe(rateLimit);
  });

  it('propagates refresh-token errors unchanged', async () => {
    const provider = new WordpressProvider();
    const refreshError = new TestRefreshTokenError('Reconnect WordPress');
    (provider as any).fetch = vi.fn(async () => {
      throw refreshError;
    });

    await expect(
      provider.replyToComment('id', token, '123', '55', 'hello', integration)
    ).rejects.toBe(refreshError);
  });

  it('propagates existing ambiguous-comment errors unchanged', async () => {
    const provider = new WordpressProvider();
    const ambiguous = new SocialCommentAmbiguousError(
      'wordpress',
      'Check WordPress before retrying'
    );
    (provider as any).fetch = vi.fn(async () => {
      throw ambiguous;
    });

    await expect(
      provider.replyToComment('id', token, '123', '55', 'hello', integration)
    ).rejects.toBe(ambiguous);
  });
});
