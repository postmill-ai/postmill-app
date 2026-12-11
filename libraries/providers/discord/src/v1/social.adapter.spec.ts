import { describe, it, expect, vi } from 'vitest';
import { DiscordProvider } from './social.adapter';

describe('DiscordProvider.analytics', () => {
  it('logs a warning and returns [] when the fetch throws', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new Error('boom');
    });
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => undefined);

    const result = await provider.analytics('guild-id', 'token', 0, {
      token: 'bot-token',
    } as any);

    expect(result).toEqual([]);
    expect(warn).toHaveBeenCalledWith('Discord analytics failed');
    // Security 3AK: no token/body content in the logged message.
    const msg = warn.mock.calls[0]?.[0] as string;
    expect(msg).not.toContain('bot-token');
  });
});

describe('DiscordProvider.comment', () => {
  const commentPost = {
    id: 'c1',
    message: 'Follow-up',
    settings: { channel: 'channel-1' },
    media: [],
  };

  it('creates a thread on the first comment and posts into it', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => ({ id: 'thread-1' }) })
      .mockResolvedValueOnce({ json: async () => ({ id: 'comment-1' }) });

    const result = await provider.comment(
      'guild-1',
      'post-msg-1',
      undefined,
      'token',
      [commentPost] as any,
      {} as any,
      { token: 'bot-token' } as any
    );

    expect((provider as any).fetch.mock.calls[0][0]).toBe(
      'https://discord.com/api/channels/channel-1/messages/post-msg-1/threads'
    );
    expect((provider as any).fetch.mock.calls[1][0]).toBe(
      'https://discord.com/api/channels/thread-1/messages'
    );
    expect(result[0].releaseURL).toBe(
      'https://discord.com/channels/guild-1/thread-1/comment-1'
    );
  });

  it('posts follow-ups into the post thread, not the parent channel', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => ({ id: 'comment-2' }) });

    const result = await provider.comment(
      'guild-1',
      'post-msg-1',
      'comment-1',
      'token',
      [commentPost] as any,
      {} as any,
      { token: 'bot-token' } as any
    );

    expect((provider as any).fetch).toHaveBeenCalledTimes(1);
    // A message-started Discord thread's id equals the post message id, so the
    // thread channel is the post id — never the parent channel from settings.
    expect((provider as any).fetch.mock.calls[0][0]).toBe(
      'https://discord.com/api/channels/post-msg-1/messages'
    );
    expect(result[0].releaseURL).toBe(
      'https://discord.com/channels/guild-1/post-msg-1/comment-2'
    );
  });

  it('posts into the existing thread when thread creation reports 160004', async () => {
    const provider = new DiscordProvider();
    const threadAlreadyExists = Object.assign(
      new Error('A thread has already been created for this message'),
      {
        json: JSON.stringify({
          message: 'A thread has already been created for this message',
          code: 160004,
        }),
        status: 400,
      }
    );
    (provider as any).fetch = vi
      .fn()
      .mockRejectedValueOnce(threadAlreadyExists)
      .mockResolvedValueOnce({ json: async () => ({ id: 'comment-1' }) });

    const result = await provider.comment(
      'guild-1',
      'post-msg-1',
      undefined,
      'token',
      [commentPost] as any,
      {} as any,
      { token: 'bot-token' } as any
    );

    expect((provider as any).fetch.mock.calls[0][0]).toBe(
      'https://discord.com/api/channels/channel-1/messages/post-msg-1/threads'
    );
    // The thread already exists, so post into the thread started from the
    // message — its channel id equals the post message id.
    expect((provider as any).fetch.mock.calls[1][0]).toBe(
      'https://discord.com/api/channels/post-msg-1/messages'
    );
    expect(result[0].status).toBe('success');
    expect(result[0].releaseURL).toBe(
      'https://discord.com/channels/guild-1/post-msg-1/comment-1'
    );
  });

  it('surfaces thread creation errors other than 160004', async () => {
    const provider = new DiscordProvider();
    const missingAccess = Object.assign(new Error('Missing Access'), {
      json: JSON.stringify({ message: 'Missing Access', code: 50001 }),
      status: 403,
    });
    (provider as any).fetch = vi
      .fn()
      .mockRejectedValueOnce(missingAccess)
      .mockResolvedValueOnce({ json: async () => ({ id: 'comment-1' }) });

    await expect(
      provider.comment(
        'guild-1',
        'post-msg-1',
        undefined,
        'token',
        [commentPost] as any,
        {} as any,
        { token: 'bot-token' } as any
      )
    ).rejects.toThrow('Missing Access');
    expect((provider as any).fetch).toHaveBeenCalledTimes(1);
  });
});

describe('DiscordProvider.authenticate', () => {
  const client = { client_id: 'id', client_secret: 'secret' } as any;

  it('throws the provider reason when the token exchange fails', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        error: 'invalid_grant',
        error_description: 'Invalid "redirect_uri" in request.',
      }),
    }));

    await expect(
      provider.authenticate({ code: 'x', codeVerifier: 'y' }, client)
    ).rejects.toThrow(
      'Discord token exchange failed: Invalid "redirect_uri" in request.'
    );
  });

  it('throws an actionable error when no server was selected (no guild in token response)', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        access_token: 'at',
        expires_in: 3600,
        refresh_token: 'rt',
        scope: 'identify guilds',
      }),
    }));

    await expect(
      provider.authenticate({ code: 'x', codeVerifier: 'y' }, client)
    ).rejects.toThrow('No Discord server was selected');
  });
});
