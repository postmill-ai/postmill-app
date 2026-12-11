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
  const postId = 'urn:li:post:abc';
  const post = [{ id: 'local-1', message: 'follow-up', settings: {} }] as any;

  it('creates a top-level comment for the first follow-up', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'x-restli-id': 'comment-1' },
      }),
    );

    const [response] = await provider.comment(
      'person-1',
      postId,
      undefined,
      'token',
      post,
      {} as any,
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.object).toBe(postId);
    expect(body.parentComment).toBeUndefined();
    expect(response.postId).toBe('comment-1');
  });

  it('replies to the previous comment with its composite URN', async () => {
    const provider = new LinkedinProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'x-restli-id': 'comment-2' },
      }),
    );

    const [response] = await provider.comment(
      'person-1',
      postId,
      'comment-1',
      'token',
      post,
      {} as any,
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.object).toBe(postId);
    expect(body.parentComment).toBe(
      'urn:li:comment:(urn:li:post:abc,comment-1)',
    );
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
