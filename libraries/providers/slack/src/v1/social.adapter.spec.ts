import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { SlackProvider } from './social.adapter';

const integration = { name: 'Postmill', picture: '' } as any;

class TestRefreshTokenError extends Error {
  constructor(...args: any[]) {
    super(args[3]);
  }
}
class TestBadBodyError extends Error {
  constructor(...args: any[]) {
    super(args[3]);
  }
}

describe('SlackProvider.deletePost failures', () => {
  beforeEach(() => {
    setSocialFetchPorts({
      RefreshTokenError: TestRefreshTokenError,
      BadBodyError: TestBadBodyError,
    } as any);
  });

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

  it.each(['invalid_auth', 'token_revoked'])(
    'classifies %s as a refresh-token error',
    async (code) => {
      const error = await deleteWithError(code);

      expect(error).toBeInstanceOf(TestRefreshTokenError);
      expect(error).not.toBeInstanceOf(TestBadBodyError);
      expect(error.message).toBe(`Slack deletion failed: ${code}`);
      expect(error.message).not.toContain('xoxb-secret-token');
    }
  );

  it('keeps ratelimited retryable', async () => {
    const error = await deleteWithError('ratelimited');

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TestRefreshTokenError);
    expect(error).not.toBeInstanceOf(TestBadBodyError);
    expect(error.message).toBe('Slack deletion failed: ratelimited');
  });

  it('classifies other API failures as bad-body errors', async () => {
    const error = await deleteWithError('channel_not_found');

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(TestRefreshTokenError);
    expect(error.message).toBe('Slack deletion failed: channel_not_found');
  });

  it('preserves already-deleted handling', async () => {
    const result = await deleteWithError('message_not_found');

    expect(result).toEqual({ status: 'already_deleted' });
  });
});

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
