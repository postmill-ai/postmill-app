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
  const commentUrn = 'urn:li:comment:(urn:li:share:123,456)';
  const encodedUrn = encodeURIComponent(commentUrn);
  const integration = {} as any;

  it('likes a comment through its full comment URN', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 201 }));

    await expect(
      provider.likeComment('user-1', 'token', postId, commentId, true, integration),
    ).resolves.toEqual({ liked: true });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/likes`,
    );
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      actor: 'urn:li:person:user-1',
      object: postId,
    });
  });

  it('unlikes a comment through its full comment URN', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));

    await expect(
      provider.likeComment('user-1', 'token', postId, commentId, false, integration),
    ).resolves.toEqual({ liked: false });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/likes?actor=${encodeURIComponent(
        'urn:li:person:user-1',
      )}`,
    );
    expect((init as RequestInit).method).toBe('DELETE');
  });

  it.each(['', postId])(
    'posts a top-level comment when the parent is %s',
    async (parentCommentId) => {
      const provider = new LinkedinProvider();
      const fetchMock = vi
        .spyOn(provider, 'fetch')
        .mockResolvedValue(new Response('{}', { status: 201 }));

      await provider.replyToComment(
        'user-1',
        'token',
        postId,
        parentCommentId,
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
      expect(JSON.parse((init as RequestInit).body as string)).toEqual({
        actor: 'urn:li:person:user-1',
        object: postId,
        message: { text: 'Thanks!' },
      });
    },
  );

  it('posts a nested reply to the activity-based parent comment URN', async () => {
    const provider = new LinkedinProvider();
    const activityCommentUrn = 'urn:li:comment:(urn:li:activity:999,456)';
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: commentId,
            object: 'urn:li:activity:999',
            commentUrn: activityCommentUrn,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 201 }));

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
      `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
        activityCommentUrn,
      )}/comments`,
    );
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      actor: 'urn:li:person:user-1',
      object: postId,
      parentComment: activityCommentUrn,
      message: { text: 'Thanks!' },
    });
  });

  it('does not wrap a comment id that is already a full comment URN', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 201 }));

    await provider.likeComment('user-1', 'token', postId, commentUrn, true, integration);

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://api.linkedin.com/rest/socialActions/${encodedUrn}/likes`,
    );
  });
});
