import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NotEnoughScopes,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
  setSocialFetchPorts,
} from '@postmill-ai/provider-kernel';
import { SlackProvider } from './social.adapter';

const integration = { name: 'Postmill', picture: '' } as any;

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
  override name = 'BadBodyError';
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
  vi.stubEnv('FRONTEND_URL', 'https://app.postmill.example');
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

  it('rejects a rate-limited list with a plain error', async () => {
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

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('SlackProvider.deletePost failures', () => {
  const deleteWithError = async (code: string) => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: false, error: code }),
    } as Response);

    return provider
      .deletePost('C1', 'xoxb-secret-token', {
        id: 'post-1',
        releaseId: '1700000000.000100',
        settings: { channel: 'C1' },
      } as any)
      .catch((error: Error) => error);
  };

  it.each([
    'invalid_auth',
    'not_authed',
    'token_revoked',
    'token_expired',
    'account_inactive',
  ])('classifies %s as a refresh-token error', async (code) => {
    const error = await deleteWithError(code);

    expect(error).toBeInstanceOf(TestRefreshTokenError);
    expect(error).not.toBeInstanceOf(TestBadBodyError);
    expect((error as Error).message).toBe(`Slack deletion failed: ${code}`);
    expect((error as Error).message).not.toContain('xoxb-secret-token');
  });

  it.each(['ratelimited', 'rate_limited'])(
    'reports %s as a retryable rate limit',
    async (code) => {
      const error = await deleteWithError(code);

      expect(error).toBeInstanceOf(TestBadBodyError);
      expect(error).not.toBeInstanceOf(TestRefreshTokenError);
      expect((error as TestBadBodyError).status).toBe(429);
      expect((error as Error).message).toBe(`Slack deletion failed: ${code}`);
      expect((error as Error).message).not.toContain('xoxb-secret-token');
    },
  );

  it('classifies other API failures as bad-body errors', async () => {
    const error = await deleteWithError('channel_not_found');

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(TestRefreshTokenError);
    expect((error as TestBadBodyError).status).toBeUndefined();
    expect((error as Error).message).toBe(
      'Slack deletion failed: channel_not_found',
    );
  });

  it('preserves already-deleted handling', async () => {
    const result = await deleteWithError('message_not_found');

    expect(result).toEqual({ status: 'already_deleted' });
  });
});

describe('SlackProvider chat.postMessage failures', () => {
  it('rejects post() permanently for channel_not_found', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(jsonResponse({ ok: false, error: 'channel_not_found' }));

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

    expect(error).toBeInstanceOf(TestBadBodyError);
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

  it('rejects comment() permanently for msg_too_long', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({ ok: false, error: 'msg_too_long' }),
    );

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

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect((error as Error).message).toBe('Slack comment failed: msg_too_long');
    expect((error as Error).message).not.toContain('xoxb-secret-token');
  });

  it.each(['invalid_auth', 'token_revoked', 'account_inactive'])(
    'rejects post() with the refresh class for %s',
    async (code) => {
      const provider = new SlackProvider();
      vi.spyOn(provider, 'fetch').mockResolvedValue(
        jsonResponse({ ok: false, error: code }),
      );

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

      expect(error).toBeInstanceOf(TestRefreshTokenError);
      expect((error as Error).message).toBe(`Slack post failed: ${code}`);
      expect((error as Error).message).not.toContain('xoxb-secret-token');
    },
  );

  it('keeps ratelimited retryable as a plain error', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({ ok: false, error: 'ratelimited' }),
    );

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
    expect(error).not.toBeInstanceOf(TestRefreshTokenError);
    expect(error).not.toBeInstanceOf(TestBadBodyError);
    expect((error as Error).message).toBe('Slack post failed: ratelimited');
    expect((error as Error).message).not.toContain('xoxb-secret-token');
  });
});

// Slack echoes the granted scopes comma-separated; grant exactly what the
// adapter requires so this stays valid when the scope list changes.
const SLACK_SCOPES = new SlackProvider().scopes.join(',');

const successfulOauth = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  access_token: 'xoxb-secret-token',
  team: { id: 'T123' },
  bot_user_id: 'B123',
  scope: SLACK_SCOPES,
  ...overrides,
});

describe('SlackProvider.authenticate', () => {
  it('returns an authorization error when the code exchange is rejected', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(jsonResponse({ ok: false, error: 'invalid_code' }));

    await expect(
      provider.authenticate({ code: 'expired', codeVerifier: 'v' }),
    ).resolves.toBe('Slack authorization failed: invalid_code');

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns an authorization error when users.info fails', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(jsonResponse(successfulOauth()))
      .mockResolvedValueOnce(
        jsonResponse({ ok: false, error: 'user_not_found' }),
      );

    const result = await provider.authenticate({
      code: 'code',
      codeVerifier: 'v',
    });

    expect(result).toBe('Slack authorization failed: user_not_found');
    expect(result).not.toContain('xoxb-secret-token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns a clear error for a malformed success response', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse(successfulOauth({ team: undefined })),
    );

    await expect(
      provider.authenticate({ code: 'code', codeVerifier: 'v' }),
    ).resolves.toBe('Slack authorization failed: invalid_response');
  });

  it('returns the connected account for a successful exchange', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch')
      .mockResolvedValueOnce(jsonResponse(successfulOauth()))
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          user: {
            name: 'slackbot',
            real_name: 'Slack Bot',
            profile: { image_original: 'https://ex.com/pic.jpg' },
          },
        }),
      );

    await expect(
      provider.authenticate({ code: 'code', codeVerifier: 'v' }),
    ).resolves.toEqual({
      id: 'T123',
      name: 'Slack Bot',
      accessToken: 'xoxb-secret-token',
      refreshToken: 'null',
      expiresIn: expect.any(Number),
      picture: 'https://ex.com/pic.jpg',
      username: 'slackbot',
    });
  });
});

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
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({ ok: false, error: 'invalid_auth' }),
    );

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
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({ ok: true, messages: [] }),
    );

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

    const result = await provider.fetchComments(
      'channel', 'token', 'post-id', undefined, {} as any, undefined, { channel: 'channel' }
    );

    expect(result.comments).toHaveLength(2);
    expect(result.comments[0].parentPlatformCommentId).toBeUndefined();
    expect(result.comments[1].parentPlatformCommentId).toBeUndefined();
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
      content: 'First reply',
    });
    expect(result.comments[0].parentPlatformCommentId).toBeUndefined();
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
  const reply = (
    provider: SlackProvider,
    postSettings: { channel?: string } | undefined = { channel: 'C_STORED' },
  ) =>
    provider.replyToComment(
      'T_TEAM',
      'token',
      '1700000000.000100',
      '1700000000.000100',
      'Thanks!',
      { name: 'Postmill', picture: '' } as any,
      undefined,
      postSettings,
    );

  it('posts to the stored conversation id instead of the team id', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ ok: true, ts: '1700000000.000200' }),
    } as Response);

    const result = await reply(provider);

    expect(result.platformCommentId).toBe('1700000000.000200');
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

  it('rejects ok:false permanently with a definite BadBody error instead of an empty id', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({ ok: false, error: 'channel_not_found' }),
    );

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(400);
    expect(error.message).toBe('Slack reply failed: channel_not_found');
    expect(error.message).not.toContain('xoxb-secret-token');
  });

  it.each(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'])(
    'classifies %s as a refresh-token error',
    async (code) => {
      const provider = new SlackProvider();
      vi.spyOn(provider, 'fetch').mockResolvedValue(
        jsonResponse({ ok: false, error: code }),
      );

      const error = await reply(provider).catch((err) => err);

      expect(error).toBeInstanceOf(TestRefreshTokenError);
      expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
      expect(error.message).toBe(`Slack reply failed: ${code}`);
    },
  );

  it.each(['ratelimited', 'rate_limited'])(
    'classifies %s as a retriable typed rate limit',
    async (code) => {
      const provider = new SlackProvider();
      vi.spyOn(provider, 'fetch').mockResolvedValue(
        jsonResponse({ ok: false, error: code }),
      );

      const error = await reply(provider).catch((err) => err);

      expect(error).toBeInstanceOf(SocialRateLimitError);
      expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
      expect((error as SocialRateLimitError).status).toBe(429);
      expect(error.message).toBe(`Slack reply failed: ${code}`);
    },
  );

  it('rethrows a definite 4xx transport BadBody error unchanged', async () => {
    const provider = new SlackProvider();
    const rejection = new TestBadBodyError(
      'slack',
      '{}',
      '{}',
      'Slack rejected the reply',
      422,
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(rejection);

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('treats a 5xx transport BadBody error as ambiguous and preserves the status', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockRejectedValue(
      new TestBadBodyError('slack', '{}', '{}', 'Unknown Error', 503),
    );

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(503);
    expect(error.message).toContain('Slack did not confirm whether the reply was posted');
    expect(error.message).toContain('Check the comment on Slack before trying again');
  });

  it('treats a lost response as ambiguous', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockRejectedValue(new Error('socket hang up'));

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check the comment on Slack before trying again');
  });

  it('treats a malformed ok response as ambiguous', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    } as Response);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
  });

  it('treats a success response without a timestamp as ambiguous', async () => {
    const provider = new SlackProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      jsonResponse({ ok: true, ts: '   ' }),
    );

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
  });

  it('rejects a missing conversation id before calling Slack', async () => {
    const provider = new SlackProvider();
    const fetchMock = vi.spyOn(provider, 'fetch');

    const error = await reply(provider, {}).catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error.status).toBe(400);
    expect(error.message).toContain('conversation id is missing');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('SlackProvider comment likes capability', () => {
  it('advertises likes as unsupported and exposes no likeComment stub', () => {
    const provider = new SlackProvider();

    expect(provider.commentsCapabilities).toEqual({
      read: true,
      reply: true,
      like: false,
    });
    expect((provider as any).likeComment).toBeUndefined();
  });
});
