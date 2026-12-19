import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { InstagramStandaloneProvider } from './social.adapter';

// Instagram Login exposes two ids on /me: `user_id` (professional account id,
// what the content APIs address) and `id` (app-scoped id, what Meta's
// deauthorize / data-deletion callbacks carry). The adapter must keep both.
const json = (value: unknown) => ({ json: async () => value });

const mockFetch = () =>
  vi.fn(async (url: string) => {
    if (url.startsWith('https://api.instagram.com/oauth/access_token')) {
      return json({ access_token: 'short', permissions: 'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_insights' });
    }
    if (url.startsWith('https://graph.instagram.com/access_token')) {
      return json({ access_token: 'long-lived', expires_in: 5184000 });
    }
    if (url.startsWith('https://graph.instagram.com/refresh_access_token')) {
      return json({ access_token: 'refreshed' });
    }
    if (url.startsWith('https://graph.instagram.com/v21.0/me?')) {
      expect(url).toContain('fields=id,user_id,');
      return json({ id: '9876543210', user_id: '17841400000000001', name: 'Rick', username: 'rick', profile_picture_url: 'https://p/x.png' });
    }
    throw new Error(`unexpected fetch ${url}`);
  });

describe('InstagramStandaloneProvider comment likes', () => {
  it('advertises read and reply but not like', () => {
    const provider = new InstagramStandaloneProvider();
    expect(provider.commentsCapabilities).toEqual({
      read: true,
      reply: true,
      like: false,
    });
  });

  it('does not expose a likeComment method that would call a non-existent edge', () => {
    const provider = new InstagramStandaloneProvider();
    expect((provider as any).likeComment).toBeUndefined();
  });
});

describe('InstagramStandaloneProvider identities', () => {
  const saved = process.env.FRONTEND_URL;
  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://app.example';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = saved;
  });

  it('authenticate: id = professional account id, rootId = app-scoped id', async () => {
    const provider = new InstagramStandaloneProvider();
    (provider as any).fetch = mockFetch();
    (provider as any).checkScopes = vi.fn();
    const result = await provider.authenticate(
      { code: 'c', codeVerifier: 'v', refresh: '' },
      { client_id: 'id', client_secret: 'secret' } as any,
    );
    expect(result).toMatchObject({ id: '17841400000000001', rootId: '9876543210', username: 'rick', accessToken: 'long-lived' });
  });

  it('refreshToken: also reports rootId so a reconnect backfills older rows', async () => {
    const provider = new InstagramStandaloneProvider();
    (provider as any).fetch = mockFetch();
    const result = await provider.refreshToken('old');
    expect(result).toMatchObject({ id: '17841400000000001', rootId: '9876543210', accessToken: 'refreshed' });
  });
});

describe('InstagramStandaloneProvider credentialed fetch identifiers', () => {
  const saved = process.env.FRONTEND_URL;
  const credentials = {
    client_id: 'CLIENT_ID',
    client_secret: 'CLIENT_SECRET',
  };
  const permissions = [
    'instagram_business_basic',
    'instagram_business_content_publish',
    'instagram_business_manage_comments',
    'instagram_business_manage_insights',
  ].join(',');

  type Handler = (url: string, callIndex: number) => Promise<any> | any;

  function setupPorts(handler: Handler) {
    let callIndex = 0;
    const undiciFetch = vi.fn(async (input: any) => {
      const current = callIndex++;
      return handler(String(input), current);
    });
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch,
      RefreshTokenError: class extends Error {},
      BadBodyError: class extends Error {},
      timer: async () => undefined,
      sharp: () => ({ metadata: async () => ({}) }),
      readOrFetch: async () => Buffer.from(''),
      safeFetch: undiciFetch as any,
    } as any);
    return undiciFetch;
  }

  function respond(body: unknown) {
    return {
      status: 200,
      json: async () => body,
    };
  }

  function timeout() {
    const err = new Error('request timed out');
    err.name = 'TimeoutError';
    throw err;
  }

  async function expectCredentialFreeTimeout(run: () => Promise<unknown>) {
    let error: Error | undefined;
    try {
      await run();
    } catch (err) {
      error = err as Error;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toBe(
      'Outbound request to instagram-standalone timed out after 30000ms'
    );
    expect(error!.message).not.toMatch(
      /https?:\/\/|client_secret|CLIENT_SECRET|SHORT_TOKEN|LONG_TOKEN|REFRESH_SECRET|access_token/
    );
  }

  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://app.example';
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = saved;
  });

  it('names the provider when refresh_access_token times out', async () => {
    setupPorts(() => timeout());
    const provider = new InstagramStandaloneProvider();
    await expectCredentialFreeTimeout(() => provider.refreshToken('REFRESH_SECRET'));
  });

  it('names the provider when refreshToken /me times out', async () => {
    setupPorts((_url, callIndex) => {
      if (callIndex === 0) return respond({ access_token: 'LONG_TOKEN' });
      return timeout();
    });
    const provider = new InstagramStandaloneProvider();
    await expectCredentialFreeTimeout(() => provider.refreshToken('REFRESH_SECRET'));
  });

  it('names the provider when the OAuth access_token POST times out', async () => {
    setupPorts(() => timeout());
    const provider = new InstagramStandaloneProvider();
    await expectCredentialFreeTimeout(() =>
      provider.authenticate(
        { code: 'CODE', codeVerifier: 'v', refresh: '' },
        credentials as any
      )
    );
  });

  it('names the provider when the token exchange times out', async () => {
    setupPorts((_url, callIndex) => {
      if (callIndex === 0) return respond({ access_token: 'SHORT_TOKEN', permissions });
      return timeout();
    });
    const provider = new InstagramStandaloneProvider();
    await expectCredentialFreeTimeout(() =>
      provider.authenticate(
        { code: 'CODE', codeVerifier: 'v', refresh: '' },
        credentials as any
      )
    );
  });

  it('names the provider when authenticate /me times out', async () => {
    setupPorts((_url, callIndex) => {
      if (callIndex === 0) return respond({ access_token: 'SHORT_TOKEN', permissions });
      if (callIndex === 1) return respond({ access_token: 'LONG_TOKEN', expires_in: 5184000 });
      return timeout();
    });
    const provider = new InstagramStandaloneProvider();
    await expectCredentialFreeTimeout(() =>
      provider.authenticate(
        { code: 'CODE', codeVerifier: 'v', refresh: '' },
        credentials as any
      )
    );
  });
});

describe('InstagramStandaloneProvider comment APIs', () => {
  it('routes comment fetch and reply to graph.instagram.com', async () => {
    const provider = new InstagramStandaloneProvider();
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('/replies') ? json({ id: 'reply-1' }) : json({ data: [], paging: {} })
    );
    (provider as any).instagramProvider.fetch = fetchMock;

    await provider.fetchComments('ig-1', 'tok', 'media-1', undefined, {} as any);
    await provider.replyToComment('ig-1', 'tok', 'media-1', 'parent-1', 'Thanks!', {} as any);

    const urls = (fetchMock.mock.calls as unknown as [string][]).map(([url]) => url);
    expect(urls).toHaveLength(2);
    expect(urls.every((url) => url.startsWith('https://graph.instagram.com/'))).toBe(true);
    expect(urls[0]).toContain('/v20.0/media-1/comments');
    expect(urls[1]).toContain('/v20.0/parent-1/replies');
  });

  it('forwards bounded analytics window options to the shared provider', async () => {
    const provider = new InstagramStandaloneProvider();
    const analytics = vi.fn().mockResolvedValue([]);
    (provider as any).instagramProvider.analytics = analytics;

    await provider.analytics('ig-1', 'tok', 30, undefined, { offsetDays: 30 });

    expect(provider.analyticsMaxWindowDays).toBe(30);
    expect(analytics).toHaveBeenCalledWith(
      'ig-1',
      'tok',
      30,
      expect.objectContaining({ instanceUrl: 'graph.instagram.com' }),
      { offsetDays: 30 }
    );
  });
});
