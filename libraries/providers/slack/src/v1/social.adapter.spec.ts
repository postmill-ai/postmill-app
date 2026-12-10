import { describe, expect, it, vi } from 'vitest';
import { SlackProvider } from './social.adapter';

const integration = { name: 'Postmill', picture: '' } as any;

describe('SlackProvider chat.postMessage failures', () => {
  it('rejects post() instead of returning an undefined release id', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: false, error: 'channel_not_found' }),
    } as Response);

    const error = await provider
      .post(
        'C1',
        'xoxb-secret-token',
        [
          {
            id: 'post-1',
            message: 'Hello',
            settings: { channel: 'C1' },
            media: [],
          } as any,
        ],
        integration,
      )
      .catch((err: Error) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Slack post failed: channel_not_found',
    );
    expect((error as Error).message).not.toContain('xoxb-secret-token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://slack.com/api/chat.postMessage',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('rejects comment() instead of returning an undefined release id', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: false, error: 'msg_too_long' }),
    } as Response);

    const error = await provider
      .comment(
        'C1',
        '1700000000.000100',
        undefined,
        'xoxb-secret-token',
        [
          {
            id: 'post-2',
            message: 'A thread reply',
            settings: { channel: 'C1' },
            media: [],
          } as any,
        ],
        integration,
      )
      .catch((err: Error) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Slack comment failed: msg_too_long',
    );
    expect((error as Error).message).not.toContain('xoxb-secret-token');
  });
});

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
});
