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
