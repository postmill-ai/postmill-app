import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { ListmonkProvider } from './social.adapter';

vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: {
    fixedDecryption: (value: string) => value,
  },
}));

const encodeCallback = (payload: Record<string, string>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

beforeEach(() => {
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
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

describe('ListmonkProvider.authenticate (S-12)', () => {
  it('accepts a valid HTTPS URL callback', async () => {
    const provider = new ListmonkProvider();
    setSocialFetchPorts({
      safeFetch: vi.fn(async (url: string) => {
        expect(url).toBe('https://listmonk.example.com/api/settings');
        return {
          ok: true,
          json: async () => ({
            data: {
              'app.site_name': 'Newsletter',
              'app.logo_url': 'https://listmonk.example.com/logo.png',
            },
          }),
        } as any;
      }),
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

    const result = await provider.authenticate({
      code: encodeCallback({
        url: 'https://listmonk.example.com',
        username: 'admin',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });

    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.name).toBe('Newsletter');
    expect(result.username).toBe('Newsletter');
  });

  it('rejects http: URLs', async () => {
    const provider = new ListmonkProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        url: 'http://listmonk.example.com',
        username: 'admin',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects localhost', async () => {
    const provider = new ListmonkProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        url: 'https://localhost',
        username: 'admin',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects literal IP addresses', async () => {
    const provider = new ListmonkProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        url: 'https://192.168.1.1',
        username: 'admin',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new ListmonkProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects missing required fields', async () => {
    const provider = new ListmonkProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ url: 'https://listmonk.example.com' } as any),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });
});

describe('ListmonkProvider.post — campaign start after create', () => {
  class NonRetriableBadBodyError extends Error {
    override name = 'BadBodyError';
    constructor(
      _identifier: string,
      _json: string,
      _body: unknown,
      message = '',
      public status?: number
    ) {
      super(message);
    }
  }

  const integration = {
    customInstanceDetails: JSON.stringify({
      url: 'https://listmonk.example.com',
      username: 'admin',
      password: 'secret',
    }),
  } as any;

  const details = [
    {
      id: 'post-1',
      message: 'hello',
      settings: { subject: 'Hello', list: '1' },
    },
  ] as any;

  const installPorts = (safeFetch: any) => {
    setSocialFetchPorts({
      safeFetch,
      isSafePublicHttpsUrl: async () => true,
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: {},
      undiciFetch: vi.fn(),
      RefreshTokenError: class extends Error {},
      BadBodyError: NonRetriableBadBodyError,
      timer: async () => undefined,
      sharp: vi.fn(),
      readOrFetch: async () => Buffer.from(''),
    } as any);
  };

  const campaignCreated = {
    ok: true,
    status: 200,
    json: async () => ({ data: { uuid: 'uuid-1', id: 7 } }),
  };

  it('does not create a second campaign when starting the first times out', async () => {
    let campaigns = 0;
    let starts = 0;
    installPorts(
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/campaigns')) {
          campaigns += 1;
          return campaignCreated;
        }
        starts += 1;
        throw new Error('safeFetch request timed out after 30000ms');
      })
    );

    const error = await new ListmonkProvider()
      .post('p1', '', details, integration)
      .catch((err) => err);

    expect(campaigns).toBe(1);
    expect(starts).toBe(1);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error.message).toContain('created but could not be started');
  });

  it('does not create a second campaign when the start call returns a 5xx', async () => {
    let campaigns = 0;
    let starts = 0;
    installPorts(
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/campaigns')) {
          campaigns += 1;
          return campaignCreated;
        }
        starts += 1;
        return {
          ok: false,
          status: 500,
          json: async () => ({ message: 'boom' }),
        };
      })
    );

    const error = await new ListmonkProvider()
      .post('p1', '', details, integration)
      .catch((err) => err);

    expect(campaigns).toBe(1);
    expect(starts).toBe(1);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
  });

  it('tells the user to start the campaign from Listmonk when the start call returns a 4xx', async () => {
    let campaigns = 0;
    let starts = 0;
    installPorts(
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/campaigns')) {
          campaigns += 1;
          return campaignCreated;
        }
        starts += 1;
        return {
          ok: false,
          status: 400,
          json: async () => ({ message: 'invalid status' }),
        };
      })
    );

    const error = await new ListmonkProvider()
      .post('p1', '', details, integration)
      .catch((err) => err);

    expect(campaigns).toBe(1);
    expect(starts).toBe(1);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error.message).toContain('created but could not be started');
  });
});
