import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Media bytes come through readOrFetch (safeFetch for URLs, readFileSync for
// local-storage paths) — stub it at the module boundary.
const readOrFetchMock = vi.fn(async () => Buffer.from('media-bytes'));
vi.mock('@postmill-ai/helpers/utils/read.or.fetch', () => ({
  readOrFetch: (...args: unknown[]) => readOrFetchMock(...args),
}));

// Keep real sharp call sites observable; the chain is only used for stills.
vi.mock('sharp', () => ({
  default: vi.fn(() => ({
    toFormat: vi.fn(function (this: any) {
      return this;
    }),
    resize: vi.fn(function (this: any) {
      return this;
    }),
    toBuffer: vi.fn().mockResolvedValue(Buffer.from('resized-image')),
  })),
}));

import sharp from 'sharp';
import { LINKEDIN_API_VERSION, LinkedinProvider } from './linkedin-base';
import { setSocialFetchPorts } from '../social-base';

class TestBadBodyError extends Error {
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

  it('posts a nested reply to the parent comment URN with the post as object (KAN-710)', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(commentResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'reply-1' }), { status: 201 })
      );

    await provider.replyToComment(
      'user-1',
      'token',
      postId,
      commentId,
      'Thanks!',
      integration,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
        postId,
      )}/comments/${commentId}`,
    );
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/comments`,
    );
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      actor: actorUrn,
      object: postId,
      parentComment: commentUrn,
      message: { text: 'Thanks!' },
    });
  });

  it.each(['', postId])(
    'treats %j as a top-level parent (KAN-710)',
    async (parentId) => {
      const provider = new LinkedinProvider();
      const fetchMock = vi
        .spyOn(provider, 'fetch')
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 'comment-1' }), { status: 201 }),
        );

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

describe('LinkedinProvider.comment', () => {
  const postId = 'urn:li:share:abc';
  const topLevel = 'urn:li:comment:(urn:li:activity:999,comment-1)';
  const post = [{ id: 'local-1', message: 'follow-up', settings: {} }] as any;
  const commentResponse = (id: string) =>
    new Response(JSON.stringify({}), {
      status: 201,
      headers: { 'x-restli-id': id },
    });
  const commentsUrl = (urn: string) =>
    `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(urn)}/comments`;

  it('creates a top-level comment for the first follow-up', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(commentResponse('comment-1'));

    const [response] = await provider.comment(
      'person-1',
      postId,
      undefined,
      'token',
      post,
      {} as any,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(commentsUrl(postId));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.object).toBe(postId);
    expect(body.parentComment).toBeUndefined();
    expect(response.postId).toBe('comment-1');
  });

  it('replies to the URN LinkedIn reports for the previous top-level comment', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ commentUrn: topLevel }), { status: 200 }),
      )
      .mockResolvedValueOnce(commentResponse('comment-2'));

    const [response] = await provider.comment(
      'person-1',
      postId,
      'comment-1',
      'token',
      post,
      {} as any,
    );

    expect(fetchMock.mock.calls[0][0]).toBe(
      `${commentsUrl(postId)}/comment-1`,
    );
    expect(fetchMock.mock.calls[1][0]).toBe(commentsUrl(topLevel));
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.object).toBe(postId);
    expect(body.parentComment).toBe(topLevel);
    expect(response.postId).toBe('comment-2');
  });

  it('replies to the top-level comment when the previous follow-up is a reply', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            commentUrn: 'urn:li:comment:(urn:li:activity:999,comment-2)',
            parentComment: topLevel,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(commentResponse('comment-3'));

    const [response] = await provider.comment(
      'person-1',
      postId,
      'comment-2',
      'token',
      post,
      {} as any,
    );

    expect(fetchMock.mock.calls[1][0]).toBe(commentsUrl(topLevel));
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.parentComment).toBe(topLevel);
    expect(response.postId).toBe('comment-3');
  });

  it.each([
    ['a transport error', new Error('network timeout')],
    ['a server error', Object.assign(new Error('unavailable'), { status: 500 })],
    ['a rate limit', Object.assign(new Error('rate limited'), { status: 429 })],
  ])(
    'propagates %s from the previous comment lookup without posting a root comment',
    async (_label, failure) => {
      const provider = new LinkedinProvider();
      const fetchMock = vi
        .spyOn(provider, 'fetch')
        .mockRejectedValueOnce(failure)
        .mockResolvedValue(commentResponse('comment-2'));

      await expect(
        provider.comment(
          'person-1',
          postId,
          'comment-1',
          'token',
          post,
          {} as any,
        ),
      ).rejects.toBe(failure);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(
        `${commentsUrl(postId)}/comment-1`,
      );
    },
  );

  it('does not post a root comment when the previous comment response has no usable URN', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'comment-1' }), { status: 200 }),
      )
      .mockResolvedValue(commentResponse('comment-2'));

    await expect(
      provider.comment(
        'person-1',
        postId,
        'comment-1',
        'token',
        post,
        {} as any,
      ),
    ).rejects.toThrow('no usable comment URN');

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([404, 410])(
    'falls back to a top-level comment when the previous comment is definitively gone (HTTP %s)',
    async (status) => {
      const provider = new LinkedinProvider();
      const fetchMock = vi
        .spyOn(provider, 'fetch')
        .mockRejectedValueOnce(
          Object.assign(new Error('previous comment gone'), { status }),
        )
        .mockResolvedValueOnce(commentResponse('comment-2'));

      const [response] = await provider.comment(
        'person-1',
        postId,
        'comment-1',
        'token',
        post,
        {} as any,
      );

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe(commentsUrl(postId));
      const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
      expect(body.object).toBe(postId);
      expect(body.parentComment).toBeUndefined();
      expect(response.postId).toBe('comment-2');
    },
  );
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
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: '456',
            commentUrn: 'urn:li:comment:(urn:li:activity:999,456)',
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: '999' }), { status: 201 })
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

describe('LinkedinProvider comment parents', () => {
  it('fetches a synced nested reply from its parent comment URN and stores the bare parent id', async () => {
    const provider = new LinkedinProvider();
    const commentUrn = 'urn:li:comment:(urn:li:activity:999,456)';
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            elements: [
              {
                actor: 'urn:li:person:parent',
                id: '456',
                commentUrn,
                object: 'urn:li:activity:999',
                message: { text: 'parent' },
                created: { time: 1 },
                commentsSummary: {
                  totalFirstLevelComments: 1,
                  aggregatedTotalComments: 1,
                },
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            elements: [
              {
                actor: 'urn:li:person:child',
                id: '789',
                message: { text: 'reply' },
                created: { time: 2 },
                parentComment: commentUrn,
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const { comments } = await provider.fetchComments(
      'id',
      'token',
      'urn:li:share:123',
      undefined,
      {} as any,
    );

    expect(comments.map((c) => c.platformCommentId)).toEqual(['456', '789']);
    expect(comments[0].parentPlatformCommentId).toBeUndefined();
    expect(comments[1].parentPlatformCommentId).toBe('456');
    const [replyUrl] = fetchMock.mock.calls[1];
    expect(replyUrl).toContain(
      `/rest/socialActions/${encodeURIComponent(commentUrn)}/comments`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetches independent reply threads with bounded concurrency', async () => {
    const provider = new LinkedinProvider();
    const roots = Array.from({ length: 10 }, (_, index) => ({
      actor: 'urn:li:person:parent',
      id: `root-${index}`,
      commentUrn: `urn:li:comment:(urn:li:activity:999,root-${index})`,
      message: { text: `root ${index}` },
      created: { time: 1 },
      commentsSummary: { aggregatedTotalComments: 1 },
    }));
    let inFlight = 0;
    let maxInFlight = 0;

    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockImplementation(async (url: any) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          const decoded = decodeURIComponent(String(url));
          if (decoded.includes('/socialActions/urn:li:share:123/comments')) {
            return new Response(JSON.stringify({ elements: roots }), { status: 200 });
          }
          const match = decoded.match(
            /urn:li:comment:\(urn:li:activity:999,(root-\d+)\)/
          );
          const rootId = match?.[1] ?? 'unknown';
          return new Response(
            JSON.stringify({
              elements: [
                {
                  actor: 'urn:li:person:child',
                  id: `reply-${rootId}`,
                  parentComment: `urn:li:comment:(urn:li:activity:999,${rootId})`,
                  message: { text: `reply to ${rootId}` },
                  created: { time: 2 },
                },
              ],
            }),
            { status: 200 }
          );
        } finally {
          inFlight--;
        }
      });

    const result = await provider.fetchComments(
      'id',
      'token',
      'urn:li:share:123',
      undefined,
      {} as any
    );

    expect(fetchMock).toHaveBeenCalledTimes(11);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(result.comments).toHaveLength(20);
    expect(result.complete).toBeUndefined();
  });

  it('bounds nested reply requests per fetch and reports an incomplete sweep', async () => {
    const provider = new LinkedinProvider();
    const roots = Array.from({ length: 50 }, (_, index) => ({
      actor: 'urn:li:person:parent',
      id: `root-${index}`,
      commentUrn: `urn:li:comment:(urn:li:activity:999,root-${index})`,
      message: { text: `root ${index}` },
      created: { time: 1 },
      commentsSummary: { aggregatedTotalComments: 1 },
    }));

    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockImplementation(async (url: any) => {
        const decoded = decodeURIComponent(String(url));
        if (decoded.includes('/socialActions/urn:li:share:123/comments')) {
          return new Response(JSON.stringify({ elements: roots }), { status: 200 });
        }
        const match = decoded.match(
          /urn:li:comment:\(urn:li:activity:999,(root-\d+)\)/
        );
        const rootId = match?.[1] ?? 'unknown';
        return new Response(
          JSON.stringify({
            elements: [
              {
                actor: 'urn:li:person:child',
                id: `reply-${rootId}`,
                parentComment: `urn:li:comment:(urn:li:activity:999,${rootId})`,
                message: { text: `reply to ${rootId}` },
                created: { time: 2 },
              },
            ],
          }),
          { status: 200 }
        );
      });

    const result = await provider.fetchComments(
      'id',
      'token',
      'urn:li:share:123',
      undefined,
      {} as any
    );

    // One root page plus 24 budgeted reply requests.
    expect(fetchMock).toHaveBeenCalledTimes(25);
    expect(result.complete).toBe(false);
    expect(result.comments).toHaveLength(50 + 24);
  });

  it('propagates a failed nested reply request so reconciliation is skipped', async () => {
    const provider = new LinkedinProvider();
    const failure = new Error('nested comments unavailable');
    vi.spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            elements: [
              {
                actor: 'urn:li:person:parent',
                id: '456',
                commentUrn: 'urn:li:comment:(urn:li:activity:999,456)',
                message: { text: 'parent' },
                created: { time: 1 },
                commentsSummary: { aggregatedTotalComments: 1 },
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockRejectedValueOnce(failure);

    await expect(
      provider.fetchComments('id', 'token', 'urn:li:share:123', undefined, {} as any),
    ).rejects.toBe(failure);
  });

  it('returns the bare parent id from replyToComment while keeping the request URN', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ id: '999' }), { status: 201 }),
      );

    const result = await provider.replyToComment(
      'user-1',
      'token',
      'urn:li:share:123',
      'urn:li:comment:(urn:li:activity:111,456)',
      'hi',
      {} as any,
    );

    expect(result.parentPlatformCommentId).toBe('456');
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse((init as RequestInit).body as string).parentComment).toBe(
      'urn:li:comment:(urn:li:activity:111,456)',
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

describe('LinkedinProvider.replyToComment outcomes', () => {
  const integration = {
    internalId: 'person',
    name: 'Person',
    profile: 'person',
    picture: '',
  } as any;

  beforeEach(() => {
    setSocialFetchPorts({ BadBodyError: TestBadBodyError } as any);
  });

  afterEach(() => {
    setSocialFetchPorts({} as any);
  });

  it('rejects with check-before-retrying guidance when the reply response is lost', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockRejectedValue(new Error('socket hang up'));

    await expect(
      provider.replyToComment(
        'person',
        'token',
        'urn:li:share:parent',
        undefined,
        'Reply',
        integration
      )
    ).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on LinkedIn before trying again'
      ),
    });
  });

  it('rejects with check-before-retrying guidance when LinkedIn omits the reply id', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({}), { status: 201 })
    );

    await expect(
      provider.replyToComment(
        'person',
        'token',
        'urn:li:share:parent',
        undefined,
        'Reply',
        integration
      )
    ).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on LinkedIn before trying again'
      ),
    });
  });

  it('rejects with check-before-retrying guidance when the reply body is malformed', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response('<html>not json</html>', { status: 201 })
    );

    await expect(
      provider.replyToComment(
        'person',
        'token',
        'urn:li:share:parent',
        undefined,
        'Reply',
        integration
      )
    ).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on LinkedIn before trying again'
      ),
    });
  });

  it('propagates a definite 4xx rejection unchanged', async () => {
    const provider = new LinkedinProvider();
    const rejection = new TestBadBodyError(
      'linkedin',
      '{}',
      '{}',
      'LinkedIn rejected the request',
      422
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(rejection);

    await expect(
      provider.replyToComment(
        'person',
        'token',
        'urn:li:share:parent',
        undefined,
        'Reply',
        integration
      )
    ).rejects.toBe(rejection);
  });

  it('treats a 5xx response after the write as ambiguous', async () => {
    const provider = new LinkedinProvider();
    const rejection = new TestBadBodyError(
      'linkedin',
      '{}',
      '{}',
      'Unknown Error',
      503
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(rejection);

    await expect(
      provider.replyToComment(
        'person',
        'token',
        'urn:li:share:parent',
        undefined,
        'Reply',
        integration
      )
    ).rejects.toMatchObject({
      name: 'BadBodyError',
      status: 503,
      message: expect.stringContaining(
        'Check the post on LinkedIn before trying again'
      ),
    });
  });
});

describe('LinkedinProvider.prepareMediaBuffer', () => {
  it('uploads an animated GIF as-is when its URL has a query string', async () => {
    const provider = new LinkedinProvider();

    const buffer = await (provider as any).prepareMediaBuffer(
      'https://host/anim.gif?x=1'
    );

    expect(sharp).not.toHaveBeenCalled();
    expect(buffer.toString()).toBe('media-bytes');
  });
});
