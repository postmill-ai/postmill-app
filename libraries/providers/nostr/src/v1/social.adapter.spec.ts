import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { Relay } from 'nostr-tools';
import { NostrProvider } from './social.adapter';

const encodeCallback = (payload: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: {
    fixedEncryption: (value: string) => `encrypted:${value}`,
    fixedDecryption: (value: string) =>
      value.startsWith('encrypted:') ? value.slice('encrypted:'.length) : value,
  },
}));

vi.mock('nostr-tools', async () => {
  const actual: any = await vi.importActual('nostr-tools');
  return {
    ...actual,
    getPublicKey: (privateKey: Uint8Array) => 'pubkey-' + Buffer.from(privateKey).toString('hex'),
    SimplePool: class {
      async get() {
        return {
          content: JSON.stringify({ name: 'Nostr User', displayName: 'Nostr User' }),
        };
      }
    },
    // Deterministic signed event so publish tests can assert the returned id.
    finalizeEvent: (template: any) => ({ ...template, id: 'nostr-event-id' }),
    Relay: {
      connect: vi.fn(),
    },
  };
});

beforeEach(() => {
  vi.mocked(Relay.connect).mockReset();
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

const postDetails = [
  { id: 'post-1', message: 'hello nostr', settings: {} },
] as any;

const relay = (overrides: Record<string, any> = {}) => ({
  publish: vi.fn(async () => ''),
  close: vi.fn(),
  ...overrides,
});

describe('NostrProvider.authenticate (S-19)', () => {
  it('accepts a valid hex private key callback and stores the key v2:-encrypted (no JWT wrapping)', async () => {
    const provider = new NostrProvider();
    const hexKey = 'aabbccdd00112233aabbccdd00112233aabbccdd00112233aabbccdd00112233';
    const result = await provider.authenticate({
      code: encodeCallback({ password: hexKey }),
      codeVerifier: 'x',
    });

    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.name).toBe('Nostr User');
    expect(result.accessToken).toBe(`encrypted:${hexKey}`);
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new NostrProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects missing password', async () => {
    const provider = new NostrProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ foo: 'bar' }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects non-string password', async () => {
    const provider = new NostrProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ password: 123 }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });
});

describe('NostrProvider publish failure handling (KAN-1219)', () => {
  it('rejects post when every relay connection fails', async () => {
    vi.mocked(Relay.connect).mockRejectedValue(
      new Error('connection refused')
    );
    const provider = new NostrProvider();

    await expect(
      provider.post('integration-1', 'encrypted:aabbcc', postDetails)
    ).rejects.toThrow(/no relay accepted/);
    expect(Relay.connect).toHaveBeenCalledTimes(5);
  });

  it('rejects post when every relay rejects the event', async () => {
    vi.mocked(Relay.connect).mockImplementation(async () =>
      relay({
        publish: vi.fn(async () => {
          throw new Error('blocked: spam');
        }),
      }) as any
    );
    const provider = new NostrProvider();

    await expect(
      provider.post('integration-1', 'encrypted:aabbcc', postDetails)
    ).rejects.toThrow(/no relay accepted/);
  });

  it('rejects a comment when every relay rejects the event', async () => {
    vi.mocked(Relay.connect).mockImplementation(async () =>
      relay({
        publish: vi.fn(async () => {
          throw new Error('blocked: spam');
        }),
      }) as any
    );
    const provider = new NostrProvider();

    await expect(
      provider.comment(
        'integration-1',
        'root-event',
        undefined,
        'encrypted:aabbcc',
        postDetails,
        {} as any
      )
    ).rejects.toThrow(/no relay accepted/);
  });

  it('succeeds with the signed event id when at least one relay accepts', async () => {
    let call = 0;
    vi.mocked(Relay.connect).mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        throw new Error('connection refused');
      }
      return relay() as any;
    });
    const provider = new NostrProvider();

    const [result] = await provider.post(
      'integration-1',
      'encrypted:aabbcc',
      postDetails
    );

    expect(result).toEqual({
      id: 'post-1',
      postId: 'nostr-event-id',
      releaseURL: 'https://primal.net/e/nostr-event-id',
      status: 'completed',
    });
    // Every relay is still attempted for reach, but a single acknowledgement
    // is enough to treat the publish as successful.
    expect(Relay.connect).toHaveBeenCalledTimes(5);
  });
});
