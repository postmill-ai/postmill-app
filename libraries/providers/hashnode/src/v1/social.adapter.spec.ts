import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  setSocialFetchPorts,
  SocialCommentAmbiguousError,
} from '@postmill-ai/provider-kernel';
import { HashnodeProvider } from './social.adapter';

const encodeCallback = (payload: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

class TestRefreshTokenError extends Error {
  constructor() {
    super('refresh token expired');
    this.name = 'RefreshTokenError';
  }
}

class TestBadBodyError extends Error {
  constructor(
    public identifier: string,
    public json: string,
    public body: unknown,
    message = '',
    public status?: number,
  ) {
    super(message);
    this.name = 'BadBodyError';
  }
}

beforeEach(() => {
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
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

describe('HashnodeProvider.authenticate (S-19)', () => {
  it('accepts a valid apiKey callback', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        data: {
          me: {
            name: 'Hashnode User',
            id: 'hid',
            profilePicture: 'https://hashnode.com/avatar.png',
            username: 'hashnodeuser',
          },
        },
      }),
    })) as any;

    const result = await provider.authenticate({
      code: encodeCallback({ apiKey: 'my-token' }),
      codeVerifier: 'x',
    });

    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.username).toBe('hashnodeuser');
    expect(result.accessToken).toBe('my-token');
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new HashnodeProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects missing apiKey', async () => {
    const provider = new HashnodeProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ foo: 'bar' }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects non-string apiKey', async () => {
    const provider = new HashnodeProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ apiKey: 123 }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });
});

describe('HashnodeProvider.createComment', () => {
  it('creates a root comment without a parentId', async () => {
    const provider = new HashnodeProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        data: { addComment: { comment: { id: 'comment-1', createdAt: 'now' } } },
      }),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.createComment(
      'id',
      'token',
      'post-id',
      'hello',
      { internalId: 'i', name: 'N' } as any,
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.variables.input).toEqual({
      postId: 'post-id',
      contentMarkdown: 'hello',
    });
    expect(result.platformCommentId).toBe('comment-1');
  });

  it('rejects GraphQL errors with null mutation data as a definite BadBody rejection', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: { addComment: null },
        errors: [{ message: 'Comment content is required' }],
      }),
    }));

    const error = await provider
      .createComment('id', 'token', 'post-id', 'hello', {
        internalId: 'i',
        name: 'N',
      } as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
    expect((error as TestBadBodyError).status).toBe(400);
    expect(error.message).toContain('Hashnode rejected the comment');
    expect(error.message).toContain('Comment content is required');
  });

  it('rejects GraphQL errors without data as a definite BadBody rejection', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        errors: [{ message: 'Comment content is required' }],
      }),
    }));

    const error = await provider
      .createComment('id', 'token', 'post-id', 'hello', {
        internalId: 'i',
        name: 'N',
      } as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
    expect((error as TestBadBodyError).status).toBe(400);
    expect(error.message).toContain('Hashnode rejected the comment');
    expect(error.message).toContain('Comment content is required');
  });

  it('rejects a missing comment id with check-before-retrying guidance', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { addComment: { comment: { id: '' } } } }),
    }));

    const error = await provider
      .createComment('id', 'token', 'post-id', 'hello', {
        internalId: 'i',
        name: 'N',
      } as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('did not return the new comment id');
    expect(error.message).toContain('Check the post on Hashnode before trying again');
  });

  it('treats a malformed mutation response as ambiguous', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    }));

    const error = await provider
      .createComment('id', 'token', 'post-id', 'hello', {
        internalId: 'i',
        name: 'N',
      } as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('did not confirm whether the comment was posted');
    expect(error.message).toContain('Check the post on Hashnode before trying again');
  });

  it('treats a transport failure as ambiguous after the mutation may have been sent', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new Error('socket hang up');
    });

    const error = await provider
      .createComment('id', 'token', 'post-id', 'hello', {
        internalId: 'i',
        name: 'N',
      } as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check the post on Hashnode before trying again');
  });

  it('preserves a typed credential error so the service can refresh the channel', async () => {
    const provider = new HashnodeProvider();
    const refreshError = new TestRefreshTokenError();
    (provider as any).fetch = vi.fn(async () => {
      throw refreshError;
    });

    await expect(
      provider.createComment('id', 'token', 'post-id', 'hello', {
        internalId: 'i',
        name: 'N',
      } as any),
    ).rejects.toBe(refreshError);
  });

  it.each([500, 502, 503, 504])(
    'converts an ambiguous HTTP %i BadBodyError into check-before-retrying guidance and preserves status',
    async (status) => {
      const provider = new HashnodeProvider();
      const upstreamError = new TestBadBodyError(
        'hashnode',
        '{"error":"upstream"}',
        '{}',
        'Unknown Error',
        status,
      );
      (provider as any).fetch = vi.fn(async () => {
        throw upstreamError;
      });

      const error = await provider
        .createComment('id', 'token', 'post-id', 'hello', {
          internalId: 'i',
          name: 'N',
        } as any)
        .catch((err) => err);

      expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
      expect(error).not.toBe(upstreamError);
      expect(error.message).toContain('did not confirm whether the comment was posted');
      expect(error.message).toContain('Check the post on Hashnode before trying again');
      expect(error.status).toBe(status);
    },
  );

  it('converts an HTTP 502 from the real fetch transport into ambiguous guidance', async () => {
    const provider = new HashnodeProvider();
    setSocialFetchPorts({
      safeFetch: vi.fn() as any,
      isSafePublicHttpsUrl: async () => true,
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: {},
      undiciFetch: vi.fn(async () => ({
        status: 502,
        text: async () => 'Bad Gateway',
      })) as any,
      RefreshTokenError: TestRefreshTokenError,
      BadBodyError: TestBadBodyError,
      timer: vi.fn(async () => undefined),
      sharp: vi.fn(),
      readOrFetch: vi.fn(),
    } as any);

    const error = await provider
      .createComment('id', 'token', 'post-id', 'hello', {
        internalId: 'i',
        name: 'N',
      } as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('did not confirm whether the comment was posted');
    expect(error.message).toContain('Check the post on Hashnode before trying again');
    expect(error.status).toBe(502);
  });

  it.each([400, 403, 422])(
    'preserves a definitive HTTP %i BadBodyError rejection',
    async (status) => {
      const provider = new HashnodeProvider();
      const rejection = new TestBadBodyError(
        'hashnode',
        '{"error":"rejected"}',
        '{}',
        'Hashnode rejected the comment: not allowed',
        status,
      );
      (provider as any).fetch = vi.fn(async () => {
        throw rejection;
      });

      await expect(
        provider.createComment('id', 'token', 'post-id', 'hello', {
          internalId: 'i',
          name: 'N',
        } as any),
      ).rejects.toBe(rejection);
    },
  );

  it('preserves a statusless BadBodyError pre-dispatch rejection', async () => {
    const provider = new HashnodeProvider();
    const rejection = new TestBadBodyError(
      'hashnode',
      '{}',
      '{}',
      'Blocked non-public destination over VPN',
    );
    (provider as any).fetch = vi.fn(async () => {
      throw rejection;
    });

    await expect(
      provider.createComment('id', 'token', 'post-id', 'hello', {
        internalId: 'i',
        name: 'N',
      } as any),
    ).rejects.toBe(rejection);
  });
});

describe('HashnodeProvider.fetchComments', () => {
  it('throws for an HTTP-200 GraphQL error payload', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({ errors: [{ message: 'invalid token' }] }),
    }));

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).rejects.toThrow('Hashnode comment fetch failed');
  });

  it('returns an empty result for a successful response with no comments', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({ data: { post: { comments: { edges: [] } } } }),
    }));

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).resolves.toEqual({ comments: [], nextCursor: undefined });
  });

  it('selects dateAdded and reply totals, and maps them onto the DTO', async () => {
    const provider = new HashnodeProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        data: {
          post: {
            comments: {
              edges: [
                {
                  node: {
                    id: 'comment-1',
                    content: { html: '<p>Hi</p>', markdown: 'Hi' },
                    author: {
                      id: 'author-1',
                      name: 'Author',
                      username: 'author',
                      profilePicture: 'https://example.com/a.png',
                    },
                    dateAdded: '2026-12-12T09:00:00.000Z',
                    totalReactions: 3,
                    replies: { totalDocuments: 2 },
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.fetchComments('id', 'token', 'post-id', undefined, {} as any);

    const body = JSON.parse((fetchMock.mock.calls[0][1] as any).body);
    expect(body.query).toContain('dateAdded');
    expect(body.query).toContain('totalDocuments');
    expect(body.query).not.toMatch(/\bcreatedAt\b/);
    expect(body.query).not.toMatch(/\breplyCount\b/);
    expect(result.comments[0]).toMatchObject({
      platformCommentId: 'comment-1',
      createdAt: '2026-12-12T09:00:00.000Z',
      likeCount: 3,
      replyCount: 2,
    });
  });

  it('converts HTML comment bodies to readable plain text', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        data: {
          post: {
            comments: {
              edges: [
                {
                  node: {
                    id: 'comment-1',
                    author: { id: 'u1', name: 'Ada', username: 'ada' },
                    content: {
                      html: '<p>Hello <em>there</em></p><p>Line &amp; two</p>',
                      markdown: 'Hello *there*\n\nLine & two',
                    },
                    dateAdded: '2026-01-01T00:00:00Z',
                    totalReactions: 2,
                    replies: { totalDocuments: 0 },
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
    })) as any;

    const result = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any
    );

    expect(result.comments[0].content).toBe('Hello there\nLine & two');
    expect(result.comments[0].content).not.toContain('<');
  });

  it('falls back to markdown when HTML is absent', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        data: {
          post: {
            comments: {
              edges: [
                {
                  node: {
                    id: 'comment-1',
                    author: { id: 'u1', name: 'Ada' },
                    content: { markdown: 'Markdown **body**' },
                    dateAdded: '2026-01-01T00:00:00Z',
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
    })) as any;

    const result = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any
    );

    expect(result.comments[0].content).toBe('Markdown **body**');
  });
});

describe('HashnodeProvider reply and root comments', () => {
  const integration = {
    internalId: 'user-1',
    name: 'Postmill',
    profile: 'postmill',
    picture: 'https://example.com/avatar.png',
  } as any;

  it('sends addReply with commentId when replying to a comment', async () => {
    const provider = new HashnodeProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        data: {
          addReply: {
            reply: {
              id: 'reply-1',
              content: { html: '<p>Thanks!</p>', markdown: 'Thanks!' },
              dateAdded: '2026-12-12T10:00:00.000Z',
            },
          },
        },
      }),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.replyToComment(
      'integration-id',
      'token',
      'post-1',
      'comment-1',
      'Thanks!',
      integration,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0][1] as any).body);
    expect(body.query).toContain('addReply');
    expect(body.query).toContain('AddReplyInput');
    expect(body.query).toContain('dateAdded');
    expect(body.query).not.toContain('addComment');
    expect(body.query).not.toContain('parentId');
    expect(body.variables).toEqual({
      input: { commentId: 'comment-1', contentMarkdown: 'Thanks!' },
    });
    expect(result).toMatchObject({
      platformCommentId: 'reply-1',
      parentPlatformCommentId: 'comment-1',
      createdAt: '2026-12-12T10:00:00.000Z',
    });
  });

  it('sends addComment without a parent when creating a top-level comment', async () => {
    const provider = new HashnodeProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        data: {
          addComment: {
            comment: {
              id: 'comment-1',
              content: { html: '<p>Hi</p>', markdown: 'Hi' },
              dateAdded: '2026-12-12T09:00:00.000Z',
            },
          },
        },
      }),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.createComment(
      'integration-id',
      'token',
      'post-1',
      'Hi',
      integration,
    );

    const body = JSON.parse((fetchMock.mock.calls[0][1] as any).body);
    expect(body.query).toContain('addComment');
    expect(body.query).toContain('dateAdded');
    expect(body.query).not.toContain('parentId');
    expect(body.variables).toEqual({
      input: { postId: 'post-1', contentMarkdown: 'Hi' },
    });
    expect(result.platformCommentId).toBe('comment-1');
    expect(result.createdAt).toBe('2026-12-12T09:00:00.000Z');
  });

  it('rejects GraphQL errors on addReply with null mutation data as a definite BadBody rejection', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: { addReply: null },
        errors: [{ message: 'Comment not found' }],
      }),
    }));

    const error = await provider
      .replyToComment('integration-id', 'token', 'post-1', 'comment-1', 'Hi', integration)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
    expect((error as TestBadBodyError).status).toBe(400);
    expect(error.message).toContain('Hashnode rejected the reply');
    expect(error.message).toContain('Comment not found');
  });

  it('rejects GraphQL errors on addReply without data as a definite BadBody rejection', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        errors: [{ message: 'Comment not found' }],
      }),
    }));

    const error = await provider
      .replyToComment('integration-id', 'token', 'post-1', 'comment-1', 'Hi', integration)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
    expect((error as TestBadBodyError).status).toBe(400);
    expect(error.message).toContain('Hashnode rejected the reply');
    expect(error.message).toContain('Comment not found');
  });

  it('rejects a missing reply id with check-before-retrying guidance', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { addReply: { reply: { id: '' } } } }),
    }));

    const error = await provider
      .replyToComment('integration-id', 'token', 'post-1', 'comment-1', 'Hi', integration)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('did not return the new reply id');
    expect(error.message).toContain('Check the comment on Hashnode before trying again');
  });

  it('treats a malformed reply response as ambiguous', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    }));

    const error = await provider
      .replyToComment('integration-id', 'token', 'post-1', 'comment-1', 'Hi', integration)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('did not confirm whether the reply was posted');
    expect(error.message).toContain('Check the comment on Hashnode before trying again');
  });

  it('treats a reply transport failure as ambiguous after the mutation may have been sent', async () => {
    const provider = new HashnodeProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new Error('socket hang up');
    });

    const error = await provider
      .replyToComment('integration-id', 'token', 'post-1', 'comment-1', 'Hi', integration)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check the comment on Hashnode before trying again');
  });

  it('preserves a typed credential error on addReply so the service can refresh the channel', async () => {
    const provider = new HashnodeProvider();
    const refreshError = new TestRefreshTokenError();
    (provider as any).fetch = vi.fn(async () => {
      throw refreshError;
    });

    await expect(
      provider.replyToComment('integration-id', 'token', 'post-1', 'comment-1', 'Hi', integration),
    ).rejects.toBe(refreshError);
  });

  it.each([500, 502, 503, 504])(
    'converts an ambiguous HTTP %i reply BadBodyError into typed check-before-retrying guidance and preserves status',
    async (status) => {
      const provider = new HashnodeProvider();
      const upstreamError = new TestBadBodyError(
        'hashnode',
        '{"error":"upstream"}',
        '{}',
        'Unknown Error',
        status,
      );
      (provider as any).fetch = vi.fn(async () => {
        throw upstreamError;
      });

      const error = await provider
        .replyToComment('integration-id', 'token', 'post-1', 'comment-1', 'Hi', integration)
        .catch((err) => err);

      expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
      expect(error).not.toBe(upstreamError);
      expect(error.message).toContain('did not confirm whether the reply was posted');
      expect(error.message).toContain('Check the comment on Hashnode before trying again');
      expect(error.status).toBe(status);
    },
  );

  it.each([400, 403, 422])(
    'preserves a definitive HTTP %i reply BadBodyError rejection',
    async (status) => {
      const provider = new HashnodeProvider();
      const rejection = new TestBadBodyError(
        'hashnode',
        '{"error":"rejected"}',
        '{}',
        'Hashnode rejected the reply: not allowed',
        status,
      );
      (provider as any).fetch = vi.fn(async () => {
        throw rejection;
      });

      await expect(
        provider.replyToComment('integration-id', 'token', 'post-1', 'comment-1', 'Hi', integration),
      ).rejects.toBe(rejection);
    },
  );
});

describe('HashnodeProvider comment likes capability', () => {
  it('advertises likes as unsupported and exposes no likeComment stub', () => {
    const provider = new HashnodeProvider();

    expect(provider.commentsCapabilities).toEqual({
      read: true,
      reply: true,
      like: false,
    });
    expect((provider as any).likeComment).toBeUndefined();
  });
});
