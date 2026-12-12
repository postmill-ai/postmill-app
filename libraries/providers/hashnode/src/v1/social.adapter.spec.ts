import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { HashnodeProvider } from './social.adapter';

const encodeCallback = (payload: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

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
    RefreshTokenError: Error,
    BadBodyError: Error,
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
});
