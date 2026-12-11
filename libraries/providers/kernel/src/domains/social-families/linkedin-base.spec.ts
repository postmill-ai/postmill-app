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

  it('falls back to a top-level comment when the previous comment cannot be read', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockRejectedValueOnce(new Error('not found'))
      .mockResolvedValueOnce(commentResponse('comment-2'));

    const [response] = await provider.comment(
      'person-1',
      postId,
      'comment-1',
      'token',
      post,
      {} as any,
    );

    expect(fetchMock.mock.calls[1][0]).toBe(commentsUrl(postId));
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.object).toBe(postId);
    expect(body.parentComment).toBeUndefined();
    expect(response.postId).toBe('comment-2');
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
