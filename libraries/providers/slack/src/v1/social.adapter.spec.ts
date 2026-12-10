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

  it('keeps replies under the root and never imports the root itself', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({
        ok: true,
        messages: [
          {
            type: 'message',
            ts: '1700000000.000100',
            thread_ts: '1700000000.000100',
            text: 'Root post',
          },
          {
            type: 'message',
            ts: '1700000000.000200',
            thread_ts: '1700000000.000100',
            text: 'First reply',
            user: 'U1',
          },
        ],
      }),
    } as Response);

    const result = await provider.fetchComments(
      'channel',
      'token',
      '1700000000.000100',
      undefined,
      {} as any,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://slack.com/api/conversations.replies?channel=channel&ts=1700000000.000100&limit=100',
      expect.anything(),
    );
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]).toMatchObject({
      platformCommentId: '1700000000.000200',
      parentPlatformCommentId: '1700000000.000100',
      content: 'First reply',
    });
  });

  it('excludes the root and sibling replies when polling a thread-child post', async () => {
    const provider = new SlackProvider();
    // Defensive: if Slack returns the whole thread for a reply's ts, none of it belongs to the reply.
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({
        ok: true,
        messages: [
          {
            type: 'message',
            ts: '1700000000.000100',
            thread_ts: '1700000000.000100',
            text: 'Root post',
          },
          {
            type: 'message',
            ts: '1700000000.000200',
            thread_ts: '1700000000.000100',
            text: 'Scheduled thread post',
            user: 'U1',
          },
          {
            type: 'message',
            ts: '1700000000.000300',
            thread_ts: '1700000000.000100',
            text: 'Reply to the thread',
            user: 'U2',
          },
        ],
      }),
    } as Response);

    const result = await provider.fetchComments(
      'channel',
      'token',
      '1700000000.000200',
      undefined,
      {} as any,
    );

    expect(result.comments).toEqual([]);
  });
});
