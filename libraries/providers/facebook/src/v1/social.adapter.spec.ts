import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  SocialRateLimitError,
  setSocialFetchPorts,
} from '@postmill-ai/provider-kernel';
import { FacebookProvider } from './social.adapter';

const MAX_PAGE_DEPTH = 50;

class NonRetriableBadBodyError extends Error {
  override name = 'BadBodyError';
}

function mockResponse(body: any, status = 200): any {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: { get: ((): null => null) as any },
  } as any;
}

function setupPorts(
  handler: (url: string, init: any, callIndex: number) => any,
  overrides: Record<string, unknown> = {}
) {
  let callIndex = 0;
  const undiciFetch = async (input: any, init: any = {}): Promise<any> => {
    const current = callIndex++;
    return handler(String(input), init, current);
  };
  setSocialFetchPorts({
    getVpnDispatcher: ((): undefined => undefined) as any,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl: (async () => true) as any,
    undiciFetch: undiciFetch as any,
    RefreshTokenError: class extends Error {},
    BadBodyError: NonRetriableBadBodyError,
    timer: (async (): Promise<void> => undefined) as any,
    sharp: (() => ({
      metadata: async () => ({ width: 100, height: 100 }),
    })) as any,
    readOrFetch: (async () => Buffer.from('x')) as any,
    safeFetch: undiciFetch as any,
    ...overrides,
  } as any);
  return { undiciFetch };
}

describe('FacebookProvider.handleErrors', () => {
  it('maps any Graph code-190 OAuthException body to refresh-token', () => {
    const provider = new FacebookProvider();
    const body = JSON.stringify({
      error: {
        code: 190,
        type: 'OAuthException',
        message: 'Invalid OAuth access token - Cannot parse access token',
      },
    });

    expect(provider.handleErrors(body, 400)).toEqual({
      type: 'refresh-token',
      value: 'Please re-authenticate your Facebook account',
    });
  });
});

describe('FacebookProvider.generateAuthUrl — FBfB config_id', () => {
  const FRONTEND = 'https://app.example.com';

  beforeEach(() => {
    process.env.FRONTEND_URL = FRONTEND;
  });

  const baseClientInfo = {
    client_id: 'app-123',
    client_secret: 'secret',
    instanceUrl: '',
  };

  it('builds the classic scope= dialog URL byte-identically when no configId is present', async () => {
    const provider = new FacebookProvider();
    const { url, state } = await provider.generateAuthUrl(baseClientInfo);

    expect(url).toBe(
      'https://www.facebook.com/v20.0/dialog/oauth' +
        `?client_id=app-123` +
        `&redirect_uri=${encodeURIComponent(
          `${FRONTEND}/integrations/social/facebook`
        )}` +
        `&state=${state}` +
        `&scope=${provider.scopes.join(',')}`
    );
    expect(url).not.toContain('config_id');
  });

  it('uses config_id and omits scope when clientInformation carries a configId', async () => {
    const provider = new FacebookProvider();
    const { url, state } = await provider.generateAuthUrl({
      ...baseClientInfo,
      configId: 'cfg-456',
    });

    expect(url).toBe(
      'https://www.facebook.com/v20.0/dialog/oauth' +
        `?client_id=app-123` +
        `&redirect_uri=${encodeURIComponent(
          `${FRONTEND}/integrations/social/facebook`
        )}` +
        `&state=${state}` +
        `&config_id=cfg-456`
    );
    expect(url).not.toContain('scope=');
  });
});

describe('FacebookProvider.fetchComments', () => {
  it('requests a valid Graph nested field selection and maps the author', async () => {
    const requests: string[] = [];
    setupPorts((url) => {
      requests.push(url);
      return mockResponse({
        data: [
          {
            id: 'comment-1',
            message: 'Hello',
            from: {
              id: 'user-1',
              name: 'Ada Lovelace',
              picture: { data: { url: 'https://cdn.example.com/ada.jpg' } },
            },
            created_time: '2024-01-01T00:00:00+0000',
            like_count: 2,
            comment_count: 0,
            user_likes: false,
          },
        ],
        paging: { cursors: { after: 'cursor-2' } },
      });
    });

    const provider = new FacebookProvider();
    const result = await provider.fetchComments(
      'page-id',
      'token',
      'post-id',
      undefined,
      {} as any
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(
      'fields=id,message,from{id,name,picture},created_time,like_count,comment_count,user_likes'
    );
    expect(requests[0]).not.toContain('from{{');
    expect(result.nextCursor).toBe('cursor-2');
    expect(result.comments).toEqual([
      expect.objectContaining({
        platformCommentId: 'comment-1',
        content: 'Hello',
        likeCount: 2,
        author: {
          id: 'user-1',
          name: 'Ada Lovelace',
          picture: 'https://cdn.example.com/ada.jpg',
        },
      }),
    ]);
  });
});

describe('FacebookProvider pagination caps and fetch routing', () => {
  beforeEach(() => {
    // each test gets a fresh port setup inside the test body
  });

  it('pages() caps /me/accounts pagination at MAX_PAGE_DEPTH pages', async () => {
    const requests: string[] = [];
    setupPorts((url) => {
      requests.push(url);
      if (url.includes('/me/accounts')) {
        const pageNumber = requests.filter((u) => u.includes('/me/accounts')).length;
        return mockResponse({
          data: [{ id: `page-${pageNumber}`, name: `Page ${pageNumber}` }],
          paging: {
            next: 'https://graph.facebook.com/v20.0/me/accounts?after=more',
          },
        });
      }
      return mockResponse({ data: [], paging: {} });
    });

    const provider = new FacebookProvider();
    const pages = await provider.pages('token');

    const accountCalls = requests.filter((u) => u.includes('/me/accounts'));
    expect(accountCalls.length).toBe(MAX_PAGE_DEPTH);
    expect(pages.length).toBe(MAX_PAGE_DEPTH);
  });

  it('pages() caps /me/businesses pagination at MAX_PAGE_DEPTH pages', async () => {
    const requests: string[] = [];
    setupPorts((url) => {
      requests.push(url);
      if (url.includes('/me/businesses')) {
        const pageNumber = requests.filter((u) => u.includes('/me/businesses')).length;
        return mockResponse({
          data: [{ id: `biz-${pageNumber}`, name: `Business ${pageNumber}` }],
          paging: {
            next: 'https://graph.facebook.com/v20.0/me/businesses?after=more',
          },
        });
      }
      // owned_pages / client_pages return empty so the inner loop exits quickly
      return mockResponse({ data: [], paging: {} });
    });

    const provider = new FacebookProvider();
    await provider.pages('token');

    const businessCalls = requests.filter((u) => u.includes('/me/businesses'));
    expect(businessCalls.length).toBe(MAX_PAGE_DEPTH);
  });

  it('fetchPageInformation() caps /me/accounts pagination at MAX_PAGE_DEPTH pages when page is not found', async () => {
    const requests: string[] = [];
    setupPorts((url) => {
      requests.push(url);
      if (url.includes('/me/accounts')) {
        return mockResponse({
          data: [{ id: 'other-page', name: 'Other Page' }],
          paging: {
            next: 'https://graph.facebook.com/v20.0/me/accounts?after=more',
          },
        });
      }
      return mockResponse({ data: [], paging: {} });
    });

    const provider = new FacebookProvider();
    await expect(
      provider.fetchPageInformation('token', { page: 'missing-page' })
    ).rejects.toThrow('Page not found in your accounts');

    const accountCalls = requests.filter((u) => u.includes('/me/accounts'));
    expect(accountCalls.length).toBe(MAX_PAGE_DEPTH);
  });

  it('fetchPageInformation() caps /me/businesses pagination at MAX_PAGE_DEPTH pages', async () => {
    const requests: string[] = [];
    setupPorts((url) => {
      requests.push(url);
      if (url.includes('/me/businesses')) {
        const pageNumber = requests.filter((u) => u.includes('/me/businesses')).length;
        return mockResponse({
          data: [{ id: `biz-${pageNumber}`, name: `Business ${pageNumber}` }],
          paging: {
            next: 'https://graph.facebook.com/v20.0/me/businesses?after=more',
          },
        });
      }
      return mockResponse({ data: [], paging: {} });
    });

    const provider = new FacebookProvider();
    await expect(
      provider.fetchPageInformation('token', { page: 'missing-page' })
    ).rejects.toThrow('Page not found in your accounts');

    const businessCalls = requests.filter((u) => u.includes('/me/businesses'));
    expect(businessCalls.length).toBe(MAX_PAGE_DEPTH);
  });

  it('analytics() routes Graph API insights calls through this.fetch()', async () => {
    const requests: Array<{ url: string; method: string }> = [];
    setupPorts((url, init) => {
      requests.push({ url, method: init.method || 'GET' });
      return mockResponse({
        data: [
          {
            name: 'page_impressions_unique',
            values: [{ value: 42, end_time: '2024-01-01T08:00:00+0000' }],
          },
        ],
      });
    });

    const provider = new FacebookProvider();
    const result = await provider.analytics('page-id', 'token', 7);

    const insightCall = requests.find((r) => r.url.includes('/insights'));
    expect(insightCall).toBeDefined();
    expect(insightCall!.url).toContain('graph.facebook.com');
    expect(insightCall!.url).toContain('/page-id/insights');
    expect(insightCall!.method).toBe('GET');
    expect(result.some((r) => r.label === 'Page Impressions')).toBe(true);
  });
});

describe('FacebookProvider.post — multiple stories in one call', () => {
  const storyDetails = [
    {
      id: 'post-1',
      message: 'hello',
      settings: { post_type: 'story' },
      media: [
        { path: 'https://cdn.example.com/one.jpg' },
        { path: 'https://cdn.example.com/two.jpg' },
      ],
    },
  ] as any;

  it('does not let a throttled second story become retriable', async () => {
    let photoCount = 0;
    const requests: string[] = [];
    setupPorts((url) => {
      requests.push(url);
      if (url.includes('/photo_stories')) {
        if (url.includes('photo_id=PHOTO_2')) {
          return mockResponse(
            {
              error: {
                code: 4,
                message: 'Application request limit reached',
              },
            },
            400
          );
        }
        return mockResponse({ post_id: 'STORY_1' });
      }
      if (url.includes('/photos')) {
        photoCount += 1;
        return mockResponse({ id: `PHOTO_${photoCount}` });
      }
      return mockResponse({ id: 'PHOTO_1' });
    });

    const provider = new FacebookProvider();
    const error = await provider
      .post('page-1', 'token', storyDetails)
      .catch((err) => err);

    const publishCalls = requests.filter((url) =>
      url.includes('/photo_stories')
    );
    // Story 1 published once; story 2's four attempts are the only retries.
    expect(
      publishCalls.filter((url) => url.includes('PHOTO_1'))
    ).toHaveLength(1);
    expect(
      publishCalls.filter((url) => url.includes('PHOTO_2'))
    ).toHaveLength(4);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
  });

  it('keeps a throttle on the first story retriable', async () => {
    const requests: string[] = [];
    setupPorts((url, _init, callIndex) => {
      requests.push(url);
      if (url.includes('/photo_stories')) {
        return mockResponse(
          {
            error: {
              code: 4,
              message: 'Application request limit reached',
            },
          },
          400
        );
      }
      return mockResponse({ id: `PHOTO_${callIndex}` });
    });

    const provider = new FacebookProvider();
    const error = await provider
      .post('page-1', 'token', storyDetails)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialRateLimitError);
    const publishCalls = requests.filter((url) =>
      url.includes('/photo_stories')
    );
    expect(publishCalls).toHaveLength(4);
  });
});


describe('FacebookProvider.replyToComment — KAN-2480', () => {
  const integration = {
    internalId: 'page-1',
    name: 'Test Page',
    profile: 'testpage',
    picture: 'https://cdn.example.com/page.jpg',
  } as any;

  it('redacts credentials from raw fetch errors in the log', async () => {
    const provider = new FacebookProvider();
    const original = new Error(
      'request failed: https://graph.facebook.com/v20.0/comment-1/comments?access_token=secret-token'
    );
    (provider as any).fetch = vi.fn(async () => {
      throw original;
    });
    const loggerError = vi
      .spyOn((provider as any).logger, 'error')
      .mockImplementation(() => undefined);

    await provider
      .replyToComment(
        'page-1',
        'secret-token',
        'post-1',
        'comment-1',
        'hi',
        integration
      )
      .catch(() => undefined);

    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0][0]).toContain('access_token=[REDACTED]');
    expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
  });
});

describe('FacebookProvider.likeComment — KAN-2455', () => {
  const integration = {
    internalId: 'page-1',
    name: 'Test Page',
    profile: 'testpage',
    picture: 'https://cdn.example.com/page.jpg',
  } as any;

  it('passes a credential-free identifier so timeout errors cannot leak the access token', async () => {
    setupPorts(() => {
      throw Object.assign(new Error('The operation was aborted'), {
        name: 'TimeoutError',
      });
    });
    const provider = new FacebookProvider();
    const loggerError = vi.spyOn((provider as any).logger, 'error');

    const err = await provider
      .likeComment('page-1', 'secret-token', 'post-1', 'comment-1', true, integration)
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('TimeoutError');
    expect(err.message).toContain('Outbound request to facebook timed out');
    expect(err.message).not.toContain('secret-token');
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
  });

  it('redacts credentials in logged errors and rethrows the original error', async () => {
    const provider = new FacebookProvider();
    const original = new Error(
      'request failed: https://graph.facebook.com/v20.0/comment-1/likes?access_token=secret-token'
    );
    (provider as any).fetch = vi.fn(async () => {
      throw original;
    });
    const loggerError = vi.spyOn((provider as any).logger, 'error');

    const err = await provider
      .likeComment('page-1', 'secret-token', 'post-1', 'comment-1', false, integration)
      .catch((e) => e);

    expect(err).toBe(original);
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0][0]).toContain('access_token=[REDACTED]');
    expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
  });
});

describe('FacebookProvider.fetchComments — KAN-2456', () => {
  it('passes a credential-free identifier so timeout errors cannot leak the access token', async () => {
    setupPorts(() => {
      throw Object.assign(new Error('The operation was aborted'), {
        name: 'TimeoutError',
      });
    });
    const provider = new FacebookProvider();

    const err = await provider
      .fetchComments('page-1', 'secret-token', 'post-1', undefined, {} as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('TimeoutError');
    expect(err.message).toContain('Outbound request to facebook timed out');
    expect(err.message).not.toContain('secret-token');
  });
});

describe('FacebookProvider.replyToComment — KAN-2448', () => {
  const integration = {
    internalId: 'page-1',
    name: 'Test Page',
    profile: 'testpage',
    picture: 'https://cdn.example.com/page.jpg',
  } as any;

  class CapturingBadBodyError extends Error {
    constructor(
      public identifier: string,
      public json: string,
      public body: unknown,
      message = '',
      public status?: number
    ) {
      super(message);
      this.name = 'BadBodyError';
    }
  }

  it('passes a credential-free identifier so timeout errors cannot leak the access token', async () => {
    setupPorts(
      () => {
        throw Object.assign(new Error('The operation was aborted'), {
          name: 'TimeoutError',
        });
      },
      { BadBodyError: CapturingBadBodyError }
    );
    const provider = new FacebookProvider();
    const loggerError = vi.spyOn((provider as any).logger, 'error');

    const err = await provider
      .replyToComment('page-1', 'secret-token', 'post-1', 'comment-1', 'hi', integration)
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('TimeoutError');
    expect(err.message).toContain('Outbound request to facebook timed out');
    expect(err.message).not.toContain('secret-token');
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
  });

  it('redacts credentials in logged errors and rethrows the original error', async () => {
    const provider = new FacebookProvider();
    const original = new Error(
      'request failed: https://graph.facebook.com/v20.0/comment-1/comments?access_token=secret-token'
    );
    (provider as any).fetch = vi.fn(async () => {
      throw original;
    });
    const loggerError = vi.spyOn((provider as any).logger, 'error');

    const err = await provider
      .replyToComment('page-1', 'secret-token', 'post-1', 'comment-1', 'hi', integration)
      .catch((e) => e);

    expect(err).toBe(original);
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0][0]).toContain('access_token=[REDACTED]');
    expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
  });

  it('propagates a sanitized provider rejection instead of returning an empty comment id', async () => {
    setupPorts(
      () =>
        mockResponse(
          {
            error: {
              code: 1346003,
              message: 'Content flagged as abusive by Facebook',
            },
          },
          400
        ),
      { BadBodyError: CapturingBadBodyError }
    );
    const provider = new FacebookProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const err = await provider
      .replyToComment('page-1', 'token', 'post-1', 'comment-1', 'hi', integration)
      .catch((e) => e);

    expect(err).toBeInstanceOf(CapturingBadBodyError);
    expect(err.message).toBe('Content flagged as abusive by Facebook');
    expect(err.status).toBe(400);
    expect(err.identifier).toBe('facebook');
  });

  it('propagates SocialRateLimitError after throttled retries', async () => {
    let calls = 0;
    setupPorts(
      () => {
        calls += 1;
        return mockResponse({ error: { message: 'Rate limit reached' } }, 429);
      },
      { BadBodyError: CapturingBadBodyError }
    );
    const provider = new FacebookProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const err = await provider
      .replyToComment('page-1', 'secret-token', 'post-1', 'comment-1', 'hi', integration)
      .catch((e) => e);

    expect(calls).toBe(4);
    expect(err).toBeInstanceOf(SocialRateLimitError);
    expect(err.status).toBe(429);
    expect(err.identifier).toBe('facebook');
    expect(err.message).toContain('facebook is rate-limiting requests');
    expect(err.message).not.toContain('secret-token');
  });

  it('throws when a 2xx response carries no comment id', async () => {
    setupPorts(
      () => mockResponse({ success: true }),
      { BadBodyError: CapturingBadBodyError }
    );
    const provider = new FacebookProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const err = await provider
      .replyToComment('page-1', 'token', 'post-1', 'comment-1', 'hi', integration)
      .catch((e) => e);

    expect(err).toBeInstanceOf(CapturingBadBodyError);
    expect(err.message).toMatch(/returned no comment id/);
  });
});

describe('FacebookProvider — KAN-2467 credential-free fetch identifiers', () => {
  const clientInfo = {
    client_id: 'app-123',
    client_secret: 'client-secret-value',
    instanceUrl: '',
  };

  it.each([0, 1, 2, 3])(
    'authenticate timeout on fetch %i names facebook and omits OAuth secrets',
    async (timeoutAt) => {
      const provider = new FacebookProvider();
      setupPorts((_url, _init, callIndex) => {
        if (callIndex === timeoutAt) {
          throw Object.assign(new Error('The operation was aborted'), {
            name: 'TimeoutError',
          });
        }
        if (callIndex === 0) return mockResponse({ access_token: 'short-token' });
        if (callIndex === 1) return mockResponse({ access_token: 'long-token' });
        if (callIndex === 2) {
          return mockResponse({
            data: provider.scopes.map((permission) => ({
              status: 'granted',
              permission,
            })),
          });
        }
        return mockResponse({});
      });

      const err = await provider
        .authenticate(
          {
            code: 'auth-code-value',
            codeVerifier: 'verifier',
          },
          clientInfo
        )
        .catch((e) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('Outbound request to facebook timed out');
      expect(err.message).not.toContain('client-secret-value');
      expect(err.message).not.toContain('auth-code-value');
      expect(err.message).not.toContain('short-token');
      expect(err.message).not.toContain('long-token');
    }
  );

  it('video-story status poll timeout names facebook and omits the access token', async () => {
    const provider = new FacebookProvider();
    setupPorts((url) => {
      if (url.includes('/video_stories?upload_phase=start')) {
        return mockResponse({
          video_id: 'video-1',
          upload_url: 'https://upload.example.com/video-1',
        });
      }
      if (url === 'https://upload.example.com/video-1') {
        return mockResponse({});
      }
      if (url.includes('/video-1?fields=status')) {
        throw Object.assign(new Error('The operation was aborted'), {
          name: 'TimeoutError',
        });
      }
      return mockResponse({});
    });

    const err = await provider
      .post('page-1', 'secret-page-token', [
        {
          id: 'post-1',
          message: 'story',
          settings: { post_type: 'story' },
          media: [{ path: 'https://cdn.example.com/story.mp4' }],
        },
      ] as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('Outbound request to facebook timed out');
    expect(err.message).not.toContain('secret-page-token');
  });

  it('postAnalytics passes the provider identifier', async () => {
    const provider = new FacebookProvider();
    let identifier: string | undefined;
    (provider as any).fetch = vi.fn(async (_url: string, _opts: any, id: string) => {
      identifier = id;
      throw Object.assign(new Error('The operation was aborted'), {
        name: 'TimeoutError',
      });
    });

    await expect(
      provider.postAnalytics('integration-1', 'secret-token', 'post-1', 7)
    ).resolves.toEqual([]);
    expect(identifier).toBe('facebook');
  });
});

describe('FacebookProvider — comment timeout redaction (KAN-2467)', () => {
  function timeoutPorts() {
    setupPorts(() => {
      throw Object.assign(new Error('The operation was aborted'), {
        name: 'TimeoutError',
      });
    });
  }

  it('replyToComment timeout names facebook and omits the access token from logs', async () => {
    const provider = new FacebookProvider();
    const logError = vi
      .spyOn((provider as any).logger, 'error')
      .mockImplementation(() => {});
    timeoutPorts();

    const err = await provider
      .replyToComment(
        'page-1',
        'secret-token',
        'post-1',
        'comment-1',
        'hello',
        {} as any
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('Outbound request to facebook timed out');
    expect(err.message).not.toContain('secret-token');
    const logged = String(logError.mock.calls[0][0]);
    expect(logged).toContain('Outbound request to facebook timed out');
    expect(logged).not.toContain('secret-token');
  });

  it.each([true, false])(
    'likeComment(%s) timeout names facebook and omits the access token from logs and errors',
    async (like) => {
      const provider = new FacebookProvider();
      const logError = vi
        .spyOn((provider as any).logger, 'error')
        .mockImplementation(() => {});
      timeoutPorts();

      const err = await provider
        .likeComment('page-1', 'secret-token', 'post-1', 'comment-1', like, {} as any)
        .catch((e) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('Outbound request to facebook timed out');
      expect(err.message).not.toContain('secret-token');
      const logged = String(logError.mock.calls[0][0]);
      expect(logged).toContain('Outbound request to facebook timed out');
      expect(logged).not.toContain('secret-token');
    }
  );
});
