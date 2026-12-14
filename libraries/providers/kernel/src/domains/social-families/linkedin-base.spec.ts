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
