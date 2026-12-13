import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINKEDIN_API_VERSION, LinkedinProvider } from './linkedin-base';
import { setSocialFetchPorts } from '../social-base';

class TestBadBodyError extends Error {
  constructor(
    public identifier: string,
    public json: string,
    public body: unknown,
    message = ''
  ) {
    super(message);
    this.name = 'BadBodyError';
  }
}

describe('LinkedinProvider.fetchComments', () => {
  beforeEach(() => {
    setSocialFetchPorts({ BadBodyError: TestBadBodyError } as any);
  });

  afterEach(() => {
    setSocialFetchPorts({} as any);
  });

  it('propagates fetch failures instead of returning an authoritative empty result', async () => {
    const provider = new LinkedinProvider();
    const failure = new Error('refresh required');
    vi.spyOn(provider, 'fetch').mockRejectedValue(failure);

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).rejects.toBe(failure);
  });

  it('returns an empty result for a successful response with no comments', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ elements: [] }), { status: 200 }),
    );

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).resolves.toEqual({ comments: [], nextCursor: undefined });
  });

  it('requests the documented created field in the comment projection', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ elements: [] }), { status: 200 }),
    );

    await provider.fetchComments('id', 'token', 'post-id', undefined, {} as any);

    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('message,created,createdAt,parentComment');
  });

  it('stores the documented created.time as the comment timestamp', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          elements: [
            {
              actor: 'urn:li:person:abc',
              id: '456',
              message: { text: 'hello' },
              created: { actor: 'urn:li:person:abc', time: 1582160678569 },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const { comments } = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any,
    );

    expect(comments[0].createdAt).toBe('2020-02-20T01:04:38.569Z');
  });

  it('prefers created.time over a createdAt fallback', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          elements: [
            {
              actor: 'urn:li:person:abc',
              id: '456',
              message: { text: 'hello' },
              created: { time: 1582160678569 },
              createdAt: 1700000000000,
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const { comments } = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any,
    );

    expect(comments[0].createdAt).toBe('2020-02-20T01:04:38.569Z');
  });

  it('falls back to createdAt when created.time is absent', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          elements: [
            {
              actor: 'urn:li:person:abc',
              id: '456',
              message: { text: 'hello' },
              createdAt: '2024-03-01T10:00:00.000Z',
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const { comments } = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any,
    );

    expect(comments[0].createdAt).toBe('2024-03-01T10:00:00.000Z');
  });

  it('leaves createdAt empty when the response has no timestamp', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          elements: [
            {
              actor: 'urn:li:person:abc',
              id: '456',
              message: { text: 'hello' },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const { comments } = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any,
    );

    expect(comments[0].createdAt).toBe('');
  });

  it('throws on a 2xx error envelope instead of reporting an empty comment set', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 401,
          serviceErrorCode: 65601,
          code: 'REVOKED_ACCESS_TOKEN',
          message: 'The token used in the request has been revoked by the user',
        }),
        { status: 200 },
      ),
    );

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).rejects.toThrow('The token used in the request has been revoked by the user');
  });

  it('throws a BadBody on a 2xx error envelope', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: { message: 'Invalid access token' } }),
        { status: 200 },
      ),
    );

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).rejects.toBeInstanceOf(TestBadBodyError);
  });

  it('throws on a 2xx body without an elements array instead of reporting an empty set', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ paging: { start: 0, count: 50 } }), { status: 200 }),
    );

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).rejects.toThrow(/malformed response/i);
  });

  it('throws when elements is present but is not an array', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ elements: null }), { status: 200 }),
    );

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).rejects.toThrow(/malformed response/i);
  });
});

describe('LinkedinProvider.deletePost', () => {
  it('does not add an organization actor to personal comment deletion', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await provider.deletePost(
      'person-1',
      'token',
      {
        id: 'post-1',
        releaseId: 'comment-1',
        parentReleaseId: 'urn:li:share:parent',
      },
      {} as any
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.linkedin.com/rest/socialActions/urn%3Ali%3Ashare%3Aparent/comments/comment-1',
      expect.objectContaining({ method: 'DELETE' })
    );
  });
});

describe('LinkedinProvider comment URNs', () => {
  const postId = 'urn:li:share:123';
  const commentId = '456';
  const activityUrn = 'urn:li:activity:999';
  const commentUrn = `urn:li:comment:(${activityUrn},${commentId})`;
  const encodedUrn = encodeURIComponent(commentUrn);
  const actorUrn = 'urn:li:person:user-1';
  const integration = {} as any;

  function commentResponse(comment: Record<string, unknown> = {}) {
    return new Response(
      JSON.stringify({
        id: commentId,
        object: activityUrn,
        commentUrn,
        ...comment,
      }),
      { status: 200 },
    );
  }

  it('likes a comment through the comment URN LinkedIn reports', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(commentResponse())
      .mockResolvedValueOnce(new Response('{}', { status: 201 }));

    await expect(
      provider.likeComment('user-1', 'token', postId, commentId, true, integration),
    ).resolves.toEqual({ liked: true });

    const [lookupUrl] = fetchMock.mock.calls[0];
    expect(lookupUrl).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
        postId,
      )}/comments/${commentId}`,
    );

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/likes`,
    );
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      actor: actorUrn,
      object: postId,
    });
  });

  it('falls back to the comment object when the payload has no commentUrn', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(commentResponse({ commentUrn: undefined }))
      .mockResolvedValueOnce(new Response('{}', { status: 201 }));

    await provider.likeComment('user-1', 'token', postId, commentId, true, integration);

    const [url] = fetchMock.mock.calls[1];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/likes`,
    );
  });

  it('unlikes a comment through the comment URN LinkedIn reports', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(commentResponse())
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    await expect(
      provider.likeComment('user-1', 'token', postId, commentId, false, integration),
    ).resolves.toEqual({ liked: false });

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/likes/${encodeURIComponent(
        actorUrn,
      )}?actor=${encodeURIComponent(actorUrn)}`,
    );
    expect((init as RequestInit).method).toBe('DELETE');
  });

  it('posts a nested reply to the parent comment URN with the post as object', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(commentResponse())
      .mockResolvedValueOnce(new Response('{}', { status: 201 }));

    await provider.replyToComment(
      'user-1',
      'token',
      postId,
      commentId,
      'Thanks!',
      integration,
    );

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/comments`,
    );
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      actor: actorUrn,
      object: postId,
      parentComment: commentUrn,
      message: { text: 'Thanks!' },
    });
  });

  it.each(['', postId])(
    'treats %j as a top-level parent',
    async (parentId) => {
      const provider = new LinkedinProvider();
      const fetchMock = vi
        .spyOn(provider, 'fetch')
        .mockResolvedValueOnce(new Response('{}', { status: 201 }));

      await provider.replyToComment(
        'user-1',
        'token',
        postId,
        parentId,
        'Thanks!',
        integration,
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
          postId,
        )}/comments`,
      );
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body).toMatchObject({
        actor: actorUrn,
        object: postId,
        message: { text: 'Thanks!' },
      });
      expect(body).not.toHaveProperty('parentComment');
    },
  );

  it('does not look up or wrap a comment id that is already a full comment URN', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 201 }));

    await provider.likeComment('user-1', 'token', postId, commentUrn, true, integration);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/likes`,
    );
  });
});

describe('LinkedinProvider comment creation IDs', () => {
  const parentUrn = 'urn:li:share:parent';
  const integration = {
    internalId: 'person',
    name: 'Person',
    profile: 'person',
    picture: '',
  } as any;
  const commentResponse = (headerId?: string) =>
    new Response(
      JSON.stringify({ id: 'comment-body-id', object: parentUrn }),
      {
        status: 201,
        headers: headerId ? { 'x-restli-id': headerId } : undefined,
      }
    );

  it.each([
    ['x-restli-id', 'comment-header-id'],
    ['body id', undefined],
  ])('uses the scheduled comment %s', async (_source, headerId) => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(commentResponse(headerId));

    const [result] = await provider.comment(
      'person',
      parentUrn,
      undefined,
      'token',
      [{ id: 'local-comment', message: 'Reply', settings: {} }],
      integration
    );

    expect(result.postId).toBe(headerId || 'comment-body-id');
    expect(result.releaseURL).toBe(
      'https://www.linkedin.com/embed/feed/update/urn:li:share:parent'
    );
  });

  it.each([
    ['x-restli-id', 'comment-header-id'],
    ['body id', undefined],
  ])('uses the inbox reply %s', async (_source, headerId) => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(commentResponse(headerId));

    const result = await provider.replyToComment(
      'person',
      'token',
      parentUrn,
      undefined,
      'Reply',
      integration
    );

    expect(result.platformCommentId).toBe(headerId || 'comment-body-id');
  });
});

describe('LinkedinProvider comment API version', () => {
  it('sends a supported LinkedIn-Version when creating a comment', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ object: 'urn:li:comment:(urn:li:share:123,999)' }),
        { status: 201 },
      ),
    );

    await provider.comment(
      'user-1',
      'urn:li:share:123',
      undefined,
      'token',
      [{ id: 'post-1', message: 'hi' } as any],
      {} as any,
    );

    const [, init] = fetchMock.mock.calls[0];
    expect((init as RequestInit).headers).toMatchObject({
      'LinkedIn-Version': LINKEDIN_API_VERSION,
    });
  });

  it('sends a supported LinkedIn-Version when replying to a comment', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: '999' }), { status: 201 }),
    );

    await provider.replyToComment(
      'user-1',
      'token',
      'urn:li:share:123',
      '456',
      'hi',
      {} as any,
    );

    const [, init] = fetchMock.mock.calls.at(-1)!;
    expect((init as RequestInit).method).toBe('POST');
    expect((init as RequestInit).headers).toMatchObject({
      'LinkedIn-Version': LINKEDIN_API_VERSION,
    });
  });
});

describe('LINKEDIN_API_VERSION', () => {
  it('is a version LinkedIn still supports', () => {
    expect(LINKEDIN_API_VERSION).toBe('202611');
  });

  it.each([
    join(__dirname, 'linkedin-base.ts'),
    join(__dirname, '../../../../linkedin-page/src/v1/social.adapter.ts'),
  ])('is the only LinkedIn-Version value in %s', (file) => {
    expect(readFileSync(file, 'utf8')).not.toMatch(
      /linkedin-version['"]?\s*:\s*['"]\d{6}['"]/i,
    );
  });
});
