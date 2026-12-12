import { describe, it, expect, vi } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { KickProvider } from './social.adapter';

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

const integration = { profile: 'streamer' } as any;

const postDetails = (id = 'p1') => [
  { id, message: 'hello chat', settings: {}, media: [] },
];

const mockResponse = (body: any) => ({
  json: async () => body,
});

describe('KickProvider.post/comment chat acceptance', () => {
  it('returns the real message id for an accepted chat message', async () => {
    const provider = new KickProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({ data: { is_sent: true, message_id: 'kick-msg-1' } })
    );

    const [result] = await provider.post(
      '123',
      'token',
      postDetails() as any,
      integration
    );

    expect(result).toMatchObject({
      id: 'p1',
      postId: 'kick-msg-1',
      status: 'posted',
      releaseURL: 'https://kick.com/streamer',
    });
  });

  it('rejects a 200 response whose message was not sent, with the provider reason', async () => {
    const provider = new KickProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({
        data: { is_sent: false, message_id: null },
        message: 'Message rejected by chat settings',
      })
    );

    await expect(
      provider.post('123', 'token', postDetails() as any, integration)
    ).rejects.toThrow(
      'Kick rejected the chat message: Message rejected by chat settings'
    );
  });

  it('rejects a sent response that omits the platform message id instead of synthesizing one', async () => {
    const provider = new KickProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({ data: { is_sent: true } })
    );

    await expect(
      provider.post('123', 'token', postDetails() as any, integration)
    ).rejects.toThrow(
      'Kick accepted the chat message but returned no message id'
    );
  });

  it('rejects an unsent comment instead of marking it published', async () => {
    const provider = new KickProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({ data: { is_sent: false, message_id: null } })
    );

    await expect(
      provider.comment(
        '123',
        'root-msg',
        undefined,
        'token',
        postDetails('comment-1') as any,
        integration
      )
    ).rejects.toThrow('Kick rejected the chat message');
  });

  it('returns the real message id for an accepted comment', async () => {
    const provider = new KickProvider();
    (provider as any).fetch = vi.fn(async () =>
      mockResponse({ data: { is_sent: true, message_id: 'kick-msg-2' } })
    );

    const [result] = await provider.comment(
      '123',
      'root-msg',
      undefined,
      'token',
      postDetails('comment-1') as any,
      integration
    );

    expect(result).toMatchObject({
      id: 'comment-1',
      postId: 'kick-msg-2',
      status: 'posted',
    });
  });
});
