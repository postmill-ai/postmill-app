import { describe, it, expect, vi } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';

vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: vi.fn(async () => {}),
}));

import { TwitchProvider } from './social.adapter';

class TestBadBodyError extends Error {
  constructor(
    public identifier: string,
    public json: string,
    public body: any,
    message: string
  ) {
    super(message);
  }
}

setSocialFetchPorts({
  safeFetch: vi.fn(),
  undiciFetch: vi.fn(),
  ssrfSafeDispatcher: {},
  getVpnDispatcher: () => undefined,
  isSafePublicHttpsUrl: async () => true,
  RefreshTokenError: Error,
  BadBodyError: TestBadBodyError,
  timer: async () => undefined,
  sharp: vi.fn(),
  readOrFetch: async () => Buffer.from(''),
} as any);

describe('TwitchProvider.authenticate', () => {
  const client = { client_id: 'id', client_secret: 'secret' } as any;

  it('accepts the scope array Twitch returns in the token response', async () => {
    const provider = new TwitchProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.includes('id.twitch.tv/oauth2/token')) {
        return {
          json: async () => ({
            access_token: 'at',
            refresh_token: 'rt',
            expires_in: 3600,
            scope: [
              'user:write:chat',
              'user:read:chat',
              'moderator:manage:announcements',
            ],
          }),
        };
      }
      return {
        json: async () => ({
          data: [
            {
              id: '123',
              display_name: 'Streamer',
              login: 'streamer',
              profile_image_url: '',
            },
          ],
        }),
      };
    });

    const result = await provider.authenticate(
      { code: 'x', codeVerifier: 'y' },
      client
    );

    expect(result.accessToken).toBe('at');
    expect(result.username).toBe('streamer');
  });

  it('throws the provider reason when the token exchange fails', async () => {
    const provider = new TwitchProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        status: 403,
        message: 'invalid client secret',
      }),
    }));

    await expect(
      provider.authenticate({ code: 'x', codeVerifier: 'y' }, client)
    ).rejects.toThrow('Twitch token exchange failed: invalid client secret');
  });
});

describe('TwitchProvider.post/comment chat acceptance', () => {
  const integration = { profile: 'streamer', providerIdentifier: 'twitch' } as any;
  const client = { client_id: 'id' } as any;
  const postDetails = (id = 'p1', settings: any = {}) => [
    { id, message: 'hello chat', settings, media: [] },
  ];
  const mockResponse = (body: any) => ({ json: async () => body });

  it('returns the real message id for an accepted chat message', async () => {
    const provider = new TwitchProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({ data: [{ message_id: 'tw-msg-1', is_sent: true }] })
    );

    const [result] = await provider.post(
      '123',
      'token',
      postDetails() as any,
      integration,
      client
    );

    expect(result).toMatchObject({
      id: 'p1',
      postId: 'tw-msg-1',
      status: 'posted',
      releaseURL: 'https://twitch.tv/streamer',
    });
  });

  it('rejects a 200 response whose chat message was dropped, with the drop reason', async () => {
    const provider = new TwitchProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({
        data: [
          {
            message_id: '',
            is_sent: false,
            drop_reason: {
              code: 'msg_rejected',
              message: 'AutoMod rejected the message',
            },
          },
        ],
      })
    );

    await expect(
      provider.post('123', 'token', postDetails() as any, integration, client)
    ).rejects.toThrow(
      'Twitch rejected the chat message: AutoMod rejected the message'
    );
  });

  it('rejects a sent response without a message id instead of synthesizing one', async () => {
    const provider = new TwitchProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({ data: [{ is_sent: true }] })
    );

    await expect(
      provider.post('123', 'token', postDetails() as any, integration, client)
    ).rejects.toThrow(
      'Twitch accepted the chat message but returned no message id'
    );
  });

  it('rejects an unsent comment instead of marking it published', async () => {
    const provider = new TwitchProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({
        data: [
          {
            message_id: '',
            is_sent: false,
            drop_reason: { code: 'msg_rejected' },
          },
        ],
      })
    );

    await expect(
      provider.comment(
        '123',
        'root-msg',
        undefined,
        'token',
        postDetails('comment-1') as any,
        integration,
        client
      )
    ).rejects.toThrow('Twitch rejected the chat message: msg_rejected');
  });

  it('returns the real message id for an accepted comment', async () => {
    const provider = new TwitchProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({ data: [{ message_id: 'tw-msg-2', is_sent: true }] })
    );

    const [result] = await provider.comment(
      '123',
      'root-msg',
      undefined,
      'token',
      postDetails('comment-1') as any,
      integration,
      client
    );

    expect(result).toMatchObject({
      id: 'comment-1',
      postId: 'tw-msg-2',
      status: 'posted',
    });
  });
});
