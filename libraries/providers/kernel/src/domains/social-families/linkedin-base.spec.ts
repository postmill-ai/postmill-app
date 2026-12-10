import { describe, expect, it, vi } from 'vitest';
import { LinkedinProvider } from './linkedin-base';

describe('LinkedinProvider.fetchComments', () => {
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
