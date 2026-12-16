import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { PeerTubeProvider } from './social.adapter';

const encodeCallback = (payload: Record<string, string>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

beforeEach(() => {
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
      blob: async () => new Blob([]),
    })) as any,
    isSafePublicHttpsUrl: async () => true,
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: {},
    undiciFetch: vi.fn(),
    RefreshTokenError: Error,
    BadBodyError: Error,
    timer: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    sharp: vi.fn(),
    readOrFetch: vi.fn(),
  } as any);
});

describe('PeerTubeProvider.authenticate (S-13)', () => {
  it('accepts a valid HTTPS instance callback', async () => {
    const provider = new PeerTubeProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.includes('/oauth-clients/local')) {
        return { json: async () => ({ client_id: 'c', client_secret: 's' }) } as any;
      }
      if (url.includes('/users/token')) {
        return { json: async () => ({ access_token: 'tok' }) } as any;
      }
      return {
        json: async () => ({
          id: 1,
          username: 'user',
          account: { displayName: 'User', avatar: { path: '/avatar.png' } },
        }),
      } as any;
    });

    const result = await provider.authenticate({
      code: encodeCallback({
        instance: 'https://peertube.example.com',
        username: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });

    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.username).toBe('user');
    expect(result.name).toBe('User');
  });

  it('rejects http: instances', async () => {
    const provider = new PeerTubeProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        instance: 'http://peertube.example.com',
        username: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid PeerTube credentials');
  });

  it('rejects localhost', async () => {
    const provider = new PeerTubeProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        instance: 'https://localhost',
        username: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid PeerTube credentials');
  });

  it('rejects literal IP addresses', async () => {
    const provider = new PeerTubeProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        instance: 'https://192.168.1.1',
        username: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid PeerTube credentials');
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new PeerTubeProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid PeerTube credentials');
  });

  it('rejects missing required fields', async () => {
    const provider = new PeerTubeProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ instance: 'https://peertube.example.com' } as any),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid PeerTube credentials');
  });
});

describe('PeerTubeProvider.comment', () => {
  const provider = new PeerTubeProvider();
  const integration = {} as any;

  beforeEach(() => {
    (provider as any).creds = () => ({
      base: 'https://peertube.example.com',
      username: 'user',
      password: 'secret',
    });
    (provider as any).login = vi.fn(async () => 'tok');
  });

  it('starts a comment thread for the first follow-up', async () => {
    const fetchMock = vi.fn(async () => ({
      json: async () => ({ comment: { id: 60 } }),
    }));
    (provider as any).fetch = fetchMock;

    const responses = await provider.comment(
      '1',
      'video-1',
      undefined,
      '',
      [{ id: 'comment-1', message: 'first reply', settings: {}, media: [] }],
      integration
    );

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://peertube.example.com/api/v1/videos/video-1/comment-threads'
    );
    expect(JSON.parse((fetchMock.mock.calls[0][1] as any).body)).toEqual({
      text: 'first reply',
    });
    expect(responses[0]).toMatchObject({ id: 'comment-1', postId: '60' });
  });

  it('replies into the previous comment thread', async () => {
    const fetchMock = vi.fn(async () => ({
      json: async () => ({ comment: { id: 61 } }),
    }));
    (provider as any).fetch = fetchMock;

    const responses = await provider.comment(
      '1',
      'video-1',
      '60',
      '',
      [{ id: 'comment-2', message: 'nested reply', settings: {}, media: [] }],
      integration
    );

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://peertube.example.com/api/v1/videos/video-1/comments/60'
    );
    expect(responses[0]).toMatchObject({ id: 'comment-2', postId: '61' });
  });
});

describe('PeerTubeProvider.deletePost', () => {
  it('deletes a second-level comment against the root video id', async () => {
    const provider = new PeerTubeProvider();
    (provider as any).creds = vi.fn(() => ({
      base: 'https://peertube.example.com',
      username: 'user',
      password: 'secret',
    }));
    (provider as any).login = vi.fn().mockResolvedValue('token');
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await provider.deletePost(
      'account',
      'unused-access-token',
      {
        id: 'comment-2',
        releaseId: 'comment-2',
        parentReleaseId: 'comment-1',
        rootReleaseId: 'video-root',
      },
      {} as any
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://peertube.example.com/api/v1/videos/video-root/comments/comment-2',
      expect.objectContaining({ method: 'DELETE' })
    );
  });
});

describe('PeerTubeProvider media validation', () => {
  const provider = new PeerTubeProvider();

  it.each([
    'https://host/clip.mp4?x=1',
    'https://host/CLIP.MP4',
  ])('accepts %s as a video', async (path) => {
    expect(await provider.checkValidity([[{ path }]])).toBe(true);
  });

  it('rejects a non-mp4 file whose query string mentions mp4', async () => {
    expect(
      await provider.checkValidity([
        [{ path: 'https://host/clip.webm?next=clip.mp4' }],
      ])
    ).toBe('PeerTube requires an .mp4 video');
  });
});
