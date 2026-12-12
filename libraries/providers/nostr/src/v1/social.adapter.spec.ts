import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import WebSocket from 'ws';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { NostrProvider } from './social.adapter';

const encodeCallback = (payload: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

const nostrMocks = vi.hoisted(() => ({
  connect: vi.fn(),
  publish: vi.fn(),
  close: vi.fn(),
  finalizeEvent: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: {
    fixedEncryption: (value: string) => `encrypted:${value}`,
    fixedDecryption: (value: string) =>
      value.startsWith('encrypted:') ? value.slice('encrypted:'.length) : value,
  },
}));

vi.mock('nostr-tools', async () => {
  const actual: any = await vi.importActual('nostr-tools');
  class RelayMock {
    url: string;
    publish = nostrMocks.publish;
    close = nostrMocks.close;
    connect = nostrMocks.connect;

    constructor(url: string) {
      this.url = url;
    }
  }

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
    // Deterministic signed event: the id is derived from created_at, so the
    // retry test proves the adapter passes a stable timestamp to the signer.
    finalizeEvent: nostrMocks.finalizeEvent,
    Relay: RelayMock,
  };
});

const PUBLISHED_AT = '2026-12-12T10:00:00.000Z';
const PUBLISHED_AT_SECONDS = Math.floor(Date.parse(PUBLISHED_AT) / 1000);
const EVENT_ID = `nostr-event-${PUBLISHED_AT_SECONDS}`;

beforeEach(() => {
  nostrMocks.connect.mockReset().mockResolvedValue(undefined);
  nostrMocks.publish.mockReset().mockResolvedValue('');
  nostrMocks.close.mockReset();
  nostrMocks.finalizeEvent
    .mockReset()
    .mockImplementation((template: any) => ({
      ...template,
      id: `nostr-event-${template.created_at}`,
    }));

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

afterEach(() => {
  vi.useRealTimers();
});

const postDetails = [
  {
    id: 'post-1',
    message: 'hello nostr',
    settings: {},
    publishedAt: PUBLISHED_AT,
  },
] as any;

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
    nostrMocks.connect.mockRejectedValue(new Error('connection refused'));
    const provider = new NostrProvider();

    await expect(
      provider.post('integration-1', 'encrypted:aabbcc', postDetails)
    ).rejects.toThrow(/no relay accepted/);
    expect(nostrMocks.connect).toHaveBeenCalledTimes(5);
  });

  it('rejects post when every relay rejects the event', async () => {
    nostrMocks.publish.mockRejectedValue(new Error('blocked: spam'));
    const provider = new NostrProvider();

    await expect(
      provider.post('integration-1', 'encrypted:aabbcc', postDetails)
    ).rejects.toThrow(/no relay accepted/);
  });

  it('rejects a comment when every relay rejects the event', async () => {
    nostrMocks.publish.mockRejectedValue(new Error('blocked: spam'));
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
    nostrMocks.connect.mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        throw new Error('connection refused');
      }
    });
    const provider = new NostrProvider();

    const [result] = await provider.post(
      'integration-1',
      'encrypted:aabbcc',
      postDetails
    );

    expect(result).toEqual({
      id: 'post-1',
      postId: EVENT_ID,
      releaseURL: `https://primal.net/e/${EVENT_ID}`,
      status: 'completed',
    });
    // Every relay is still attempted for reach, but a single acknowledgement
    // is enough to treat the publish as successful.
    expect(nostrMocks.connect).toHaveBeenCalledTimes(5);
  });
});

describe('NostrProvider relay connect timeout (KAN-1472)', () => {
  it('passes a connect timeout to every relay', async () => {
    const provider = new NostrProvider();

    await provider.post('integration-1', 'encrypted:aabbcc', postDetails);

    expect(nostrMocks.connect).toHaveBeenCalledTimes(5);
    for (const [options] of nostrMocks.connect.mock.calls) {
      expect(options).toEqual({ timeout: 4000 });
    }
  });

  it('skips a relay whose connect never resolves after the timeout and still publishes', async () => {
    vi.useFakeTimers();
    let call = 0;
    nostrMocks.connect.mockImplementation((options: any) => {
      call += 1;
      if (call === 1) {
        return new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('connection timed out')),
            options.timeout
          )
        );
      }
      return Promise.resolve();
    });
    const provider = new NostrProvider();

    const publishing = provider.post(
      'integration-1',
      'encrypted:aabbcc',
      postDetails
    );
    await vi.advanceTimersByTimeAsync(4000);
    const [result] = await publishing;

    expect(result.status).toBe('completed');
    expect(result.postId).toBe(EVENT_ID);
    // The stalled relay is abandoned and the remaining four are attempted.
    expect(nostrMocks.connect).toHaveBeenCalledTimes(5);
  });

  it('closes a socket whose handshake is still pending at the timeout', async () => {
    vi.useFakeTimers();
    let closedReadyState: number | undefined;
    const socket = {
      readyState: WebSocket.CONNECTING,
      close: vi.fn(() => {
        closedReadyState = socket.readyState;
        socket.readyState = WebSocket.CLOSED;
      }),
    };
    let call = 0;
    nostrMocks.connect.mockImplementation(function (this: any, options: any) {
      call += 1;
      if (call > 1) {
        return Promise.resolve();
      }
      this.ws = socket;
      // The handshake stays pending past the timeout and would otherwise
      // complete and leave a live connection behind.
      setTimeout(() => {
        if (socket.readyState === WebSocket.CONNECTING) {
          socket.readyState = WebSocket.OPEN;
        }
      }, options.timeout + 1000);
      return new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('connection timed out')),
          options.timeout
        )
      );
    });
    const provider = new NostrProvider();

    const publishing = provider.post(
      'integration-1',
      'encrypted:aabbcc',
      postDetails
    );
    await vi.advanceTimersByTimeAsync(4000);
    const [result] = await publishing;

    expect(result.status).toBe('completed');
    expect(socket.close).toHaveBeenCalledTimes(1);
    // It was closed while the handshake was still in flight, not after it
    // opened (Relay.close() would leave a CONNECTING socket alone).
    expect(closedReadyState).toBe(WebSocket.CONNECTING);

    await vi.advanceTimersByTimeAsync(2000);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  it('reuses the same event id on a retry', async () => {
    const provider = new NostrProvider();

    const [first] = await provider.post(
      'integration-1',
      'encrypted:aabbcc',
      postDetails
    );
    const [retry] = await provider.post(
      'integration-1',
      'encrypted:aabbcc',
      postDetails
    );

    expect(retry.postId).toBe(first.postId);
    expect(nostrMocks.finalizeEvent.mock.calls[0][0].created_at).toBe(
      PUBLISHED_AT_SECONDS
    );
    expect(nostrMocks.finalizeEvent.mock.calls[1][0].created_at).toBe(
      PUBLISHED_AT_SECONDS
    );
  });
});
