import { describe, expect, it, vi } from 'vitest';
import { SlackProvider } from './social.adapter';

describe('SlackProvider.fetchComments', () => {
  it('throws for an HTTP-200 API error payload', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: false, error: 'invalid_auth' }),
    } as Response);

    await expect(
      provider.fetchComments('channel', 'token', 'post-id', undefined, {} as any),
    ).rejects.toThrow('Slack comment fetch failed');
  });

  it('returns an empty result for a successful response with no replies', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: true, messages: [] }),
    } as Response);

    await expect(
      provider.fetchComments('channel', 'token', 'post-id', undefined, {} as any),
    ).resolves.toEqual({ comments: [], nextCursor: undefined });
  });

  it('treats a direct reply to the post as top-level (no parent)', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({
        ok: true,
        messages: [
          { ts: 'post-id', text: 'the post' },
          { ts: '111.1', text: 'first reply', user: 'U1', thread_ts: 'post-id' },
          { ts: '111.2', text: 'second reply', user: 'U2', thread_ts: 'post-id' },
        ],
        response_metadata: { next_cursor: '' },
      }),
    } as Response);

    const result = await provider.fetchComments('channel', 'token', 'post-id', undefined, {} as any);

    expect(result.comments).toHaveLength(2);
    expect(result.comments[0].parentPlatformCommentId).toBeUndefined();
    expect(result.comments[1].parentPlatformCommentId).toBeUndefined();
  });
});
