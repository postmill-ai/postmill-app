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
