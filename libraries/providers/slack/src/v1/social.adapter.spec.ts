import { describe, expect, it, vi } from 'vitest';
import { NotEnoughScopes } from '@postmill-ai/provider-kernel';
import { SlackProvider } from './social.adapter';

describe('SlackProvider OAuth scopes', () => {
  it('requests history access for public and private conversations', () => {
    const provider = new SlackProvider();

    expect(provider.scopes).toEqual(
      expect.arrayContaining(['channels:history', 'groups:history']),
    );
  });
});

describe('SlackProvider.post', () => {
  it('stores the conversation id returned by chat.postMessage', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch')
      .mockResolvedValueOnce({ json: async () => ({ ok: true }) } as Response)
      .mockResolvedValueOnce({
        json: async () => ({ ts: '1700000000.000100', channel: 'C_STORED' }),
      } as Response)
      .mockResolvedValueOnce({
        json: async () => ({ permalink: 'https://example.slack.com/archives/C_STORED/p1700000000000100' }),
      } as Response);

    const [result] = await provider.post(
      'T_TEAM',
      'token',
      [{
        id: 'post-1',
        message: 'Hello',
        settings: { __type: 'slack', channel: 'C_ALIAS' },
      }],
      { name: 'Postmill', picture: '' } as any,
    );

    expect(result).toMatchObject({
      postId: '1700000000.000100',
      settings: { __type: 'slack', channel: 'C_STORED' },
    });
  });

  it('keeps the stored channel when chat.postMessage omits one', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch')
      .mockResolvedValueOnce({ json: async () => ({ ok: true }) } as Response)
      .mockResolvedValueOnce({
        json: async () => ({ ts: '1700000000.000100' }),
      } as Response)
      .mockResolvedValueOnce({ json: async () => ({}) } as Response);

    const [result] = await provider.post(
      'T_TEAM',
      'token',
      [{
        id: 'post-1',
        message: 'Hello',
        settings: { __type: 'slack', channel: 'C_STORED' },
      }],
      { name: 'Postmill', picture: '' } as any,
    );

    expect(result.settings).toEqual({ __type: 'slack', channel: 'C_STORED' });
  });
});

describe('SlackProvider.fetchComments', () => {
  it('throws for an HTTP-200 API error payload', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: false, error: 'invalid_auth' }),
    } as Response);

    await expect(
      provider.fetchComments(
        'T_TEAM',
        'token',
        'post-id',
        undefined,
        {} as any,
        undefined,
        { channel: 'C_STORED' },
      ),
    ).rejects.toThrow('Slack comment fetch failed');
  });

  it('returns an empty result for a successful response with no replies', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: true, messages: [] }),
    } as Response);

    await expect(
      provider.fetchComments(
        'T_TEAM',
        'token',
        'post-id',
        undefined,
        {} as any,
        undefined,
        { channel: 'C_STORED' },
      ),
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
      'T_TEAM',
      'token',
      '1700000000.000100',
      undefined,
      {} as any,
      undefined,
      { channel: 'C_STORED' },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://slack.com/api/conversations.replies?channel=C_STORED&ts=1700000000.000100&limit=100',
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
    // Slack returns the whole flat thread for a reply's ts, not just that reply's children.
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
      'T_TEAM',
      'token',
      '1700000000.000200',
      undefined,
      {} as any,
      undefined,
      { channel: 'C_STORED' },
    );

    expect(result.comments).toEqual([]);
  });

  it('reports missing history scopes so the channel can be reconnected', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: false, error: 'missing_scope' }),
    } as Response);

    await expect(
      provider.fetchComments(
        'T_TEAM',
        'token',
        'post-id',
        undefined,
        {} as any,
        undefined,
        { channel: 'C_STORED' },
      ),
    ).rejects.toBeInstanceOf(NotEnoughScopes);
  });
});

describe('SlackProvider.replyToComment', () => {
  it('posts to the stored conversation id instead of the team id', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: true, ts: '1700000000.000200' }),
    } as Response);

    await provider.replyToComment(
      'T_TEAM',
      'token',
      '1700000000.000100',
      '1700000000.000100',
      'Thanks!',
      { name: 'Postmill', picture: '' } as any,
      undefined,
      { channel: 'C_STORED' },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://slack.com/api/chat.postMessage',
      expect.objectContaining({
        body: JSON.stringify({
          channel: 'C_STORED',
          thread_ts: '1700000000.000100',
          text: 'Thanks!',
          username: 'Postmill',
          icon_url: '',
        }),
      }),
    );
  });
});
