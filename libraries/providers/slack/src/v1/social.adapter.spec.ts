import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { SlackProvider } from './social.adapter';

class TestRefreshTokenError extends Error {
  constructor(
    readonly identifier: string,
    readonly json: string,
    readonly body: BodyInit,
    message = '',
  ) {
    super(message);
  }
}

class TestBadBodyError extends Error {
  constructor(
    readonly identifier: string,
    readonly json: string,
    readonly body: BodyInit,
    message = '',
    readonly status?: number,
  ) {
    super(message);
  }
}

const jsonResponse = (body: Record<string, unknown>) =>
  ({
    json: async () => body,
  }) as Response;

beforeEach(() => {
  // The kernel's BadBody/RefreshToken proxies construct the port-injected
  // classes, so every test that can throw them needs the ports wired.
  setSocialFetchPorts({
    RefreshTokenError: TestRefreshTokenError,
    BadBodyError: TestBadBodyError,
  } as any);
});

describe('SlackProvider.channels', () => {
  it('returns every page and follows response_metadata.next_cursor', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          channels: [{ id: 'C1', name: 'general' }],
          response_metadata: { next_cursor: 'cursor-2' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          channels: [{ id: 'C2', name: 'random' }],
          response_metadata: { next_cursor: '' },
        }),
      );

    await expect(provider.channels('xoxb-secret-token', {}, 'team-1')).resolves.toEqual([
      { id: 'C1', name: 'general' },
      { id: 'C2', name: 'random' },
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain(
      'https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=100',
    );
    expect(fetchMock.mock.calls[1][0]).toContain('&cursor=cursor-2');
  });

  it('stops after one page when Slack returns no next_cursor', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({
        ok: true,
        channels: [{ id: 'C1', name: 'general' }],
      }),
    );

    await expect(provider.channels('token', {}, 'team-1')).resolves.toEqual([
      { id: 'C1', name: 'general' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops at the page cap when Slack keeps returning a cursor', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({
        ok: true,
        channels: [],
        response_metadata: { next_cursor: 'more' },
      }),
    );

    await expect(provider.channels('token', {}, 'team-1')).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(100);
  });

  it.each(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'])(
    'returns a reconnect-classified error for %s',
    async (code) => {
      const provider = new SlackProvider();
      vi.spyOn(provider, 'fetch').mockResolvedValue(
        jsonResponse({ ok: false, error: code }),
      );

      const error = await provider
        .channels('xoxb-secret-token', {}, 'team-1')
        .catch((err: Error) => err);

      expect(error).toBeInstanceOf(TestRefreshTokenError);
      expect((error as Error).message).toBe(`Slack channels failed: ${code}`);
      expect((error as Error).message).not.toContain('xoxb-secret-token');
    },
  );

  it('returns a non-retriable classified error instead of a TypeError for other failures', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({ ok: false, error: 'channel_not_found' }),
    );

    const error = await provider
      .channels('xoxb-secret-token', {}, 'team-1')
      .catch((err: Error) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(
      'Slack channels failed: channel_not_found',
    );
    expect((error as Error).message).not.toContain('xoxb-secret-token');
  });

  it('retries a rate-limited list as a plain retryable error', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({ ok: false, error: 'ratelimited' }),
    );

    const error = await provider
      .channels('xoxb-secret-token', {}, 'team-1')
      .catch((err: Error) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TestBadBodyError);
    expect((error as Error).message).toBe('Slack channels failed: ratelimited');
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
