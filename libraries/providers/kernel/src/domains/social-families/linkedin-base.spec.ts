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
      'LinkedIn-Version': '202601',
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

    const [, init] = fetchMock.mock.calls[0];
    expect((init as RequestInit).headers).toMatchObject({
      'LinkedIn-Version': '202601',
    });
  });
});
