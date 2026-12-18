import { describe, it, expect, vi } from 'vitest';
import {
  SocialAbstract,
  SocialRateLimitError,
  setSocialFetchPorts,
} from './social-base';

class TestProvider extends SocialAbstract {
  identifier = 'test';

  dimensions(path: string) {
    return this.getImageDimensions(path);
  }
}

class TestBadBodyError extends Error {
  constructor(
    public identifier: string,
    public json: string,
    public body: any,
    message: string,
    public status?: number
  ) {
    super(message);
  }
}

function setPorts(
  undiciFetch: any,
  vpnDispatcher?: any,
  isSafePublicHttpsUrl: (url: string) => Promise<boolean> = async () => true
) {
  setSocialFetchPorts({
    getVpnDispatcher: () => vpnDispatcher,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl,
    undiciFetch,
    RefreshTokenError: class RefreshTokenError extends Error {} as any,
    BadBodyError: TestBadBodyError as any,
    timer: async () => undefined,
    sharp: undefined,
    readOrFetch: async () => Buffer.from(''),
    safeFetch: vi.fn() as any,
  });
}

describe('SocialAbstract.fetch', () => {
  it.each([200, 201, 202, 204])('treats HTTP %i as success', async (status) => {
    setPorts(
      vi.fn(async () => new Response(status === 204 ? null : '{}', { status }))
    );
    const result = await new TestProvider().fetch('https://api.example.com/x');
    expect(result.status).toBe(status);
  });

  it('still rejects non-2xx with BadBodyError', async () => {
    setPorts(
      vi.fn(
        async () => new Response('{"error":"nope"}', { status: 400 })
      )
    );
    await expect(
      new TestProvider().fetch('https://api.example.com/x')
    ).rejects.toBeInstanceOf(TestBadBodyError);
  });

  it.each([
    [
      'Graph code 4 (application request limit)',
      { error: { code: 4, message: 'Application request limit reached' } },
    ],
    [
      'Graph code 613 with lowercase rate limit text',
      {
        error: {
          code: 613,
          message: 'Calls to this api have exceeded the rate limit.',
        },
      },
    ],
    [
      'a Graph throttle error_subcode',
      { error: { code: 80004, error_subcode: 2446079 } },
    ],
    [
      'Graph code 80001 (Pages BUC limit) without rate-limit text',
      {
        error: {
          code: 80001,
          message:
            'There have been too many calls to this Page account. Wait a bit and try again.',
        },
      },
    ],
    [
      'Graph code 80002 (Instagram BUC limit) without rate-limit text',
      {
        error: {
          code: 80002,
          message:
            'There have been too many calls to this Instagram account. Wait a bit and try again.',
        },
      },
    ],
    [
      'mixed-case rate limit text on a non-throttle code',
      { error: { code: 80004, message: 'RATE LIMIT exceeded' } },
    ],
  ])('retries a 400 reporting %s', async (_label, body) => {
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(body), { status: 400 })
      )
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    setPorts(undiciFetch);

    const result = await new TestProvider().fetch(
      'https://graph.facebook.com/v20.0/me/feed'
    );

    expect(result.status).toBe(200);
    expect(undiciFetch).toHaveBeenCalledTimes(2);
  });

  it('gives up on persistent Graph throttling with a retriable error, not BadBodyError', async () => {
    const undiciFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { code: 4, message: 'Application request limit reached' },
          }),
          { status: 400 }
        )
    );
    setPorts(undiciFetch);

    const error = await new TestProvider()
      .fetch('https://graph.facebook.com/v20.0/me/feed')
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialRateLimitError);
    expect(error).not.toBeInstanceOf(TestBadBodyError);
    expect((error as SocialRateLimitError).status).toBe(400);
    expect((error as SocialRateLimitError).retryable).toBe(true);
    expect(error.message).toContain('rate-limiting');
    expect(error.message.toLowerCase()).toContain('rate limit');
    // The initial attempt plus three in-transport retries.
    expect(undiciFetch).toHaveBeenCalledTimes(4);
  });

  it.each(['POST', 'post', 'PATCH'])(
    'does not retry a non-idempotent %s after an ambiguous HTTP 500',
    async (method) => {
      const undiciFetch = vi.fn(
        async () => new Response('{"errors":[{"message":"server error"}]}', { status: 500 })
      );
      setPorts(undiciFetch);

      const error = await new TestProvider()
        .fetch('https://gql.hashnode.com', {
          method,
          body: '{"query":"mutation AddComment"}',
        })
        .catch((err) => err);

      expect(error).toBeInstanceOf(TestBadBodyError);
      expect((error as TestBadBodyError).status).toBe(500);
      expect(undiciFetch).toHaveBeenCalledTimes(1);
    }
  );

  class MappedRetryProvider extends TestProvider {
    override handleErrors(body: string) {
      if (body.includes('Service Unavailable')) {
        return { type: 'retry' as const, value: 'Service Unavailable' };
      }
      return undefined;
    }
  }

  it.each(['POST', 'post', 'PATCH'])(
    'does not retry a non-idempotent %s when a provider maps HTTP 500 to retry',
    async (method) => {
      const undiciFetch = vi.fn(
        async () =>
          new Response('{"message":"Service Unavailable"}', { status: 500 })
      );
      setPorts(undiciFetch);

      const error = await new MappedRetryProvider()
        .fetch('https://api.linkedin.com/rest/posts', {
          method,
          body: '{}',
        })
        .catch((err) => err);

      expect(error).toBeInstanceOf(TestBadBodyError);
      expect((error as TestBadBodyError).status).toBe(500);
      expect(undiciFetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['GET', 'PUT', 'DELETE'])(
    'still retries an idempotent %s when a provider maps HTTP 500 to retry',
    async (method) => {
      const undiciFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('{"message":"Service Unavailable"}', { status: 500 })
        )
        .mockResolvedValueOnce(new Response('{}', { status: 200 }));
      setPorts(undiciFetch);

      const result = await new MappedRetryProvider().fetch(
        'https://api.example.com/x',
        { method }
      );

      expect(result.status).toBe(200);
      expect(undiciFetch).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['POST', 'post', 'PATCH'])(
    'does not retry a non-idempotent %s on HTTP 500 with a rate-limit body',
    async (method) => {
      const undiciFetch = vi.fn(
        async () =>
          new Response('{"error":"rate limit exceeded"}', { status: 500 })
      );
      setPorts(undiciFetch);

      const error = await new TestProvider()
        .fetch('https://api.example.com/x', { method, body: '{}' })
        .catch((err) => err);

      expect(error).toBeInstanceOf(TestBadBodyError);
      expect(error).not.toBeInstanceOf(SocialRateLimitError);
      expect((error as TestBadBodyError).status).toBe(500);
      expect(undiciFetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['POST', 'PATCH'])(
    'does not retry a non-idempotent %s on mapped HTTP 500 with a rate-limit body',
    async (method) => {
      class RateLimitedRetryProvider extends TestProvider {
        override handleErrors(body: string) {
          if (body.includes('RATE_LIMIT_EXCEEDED')) {
            return { type: 'retry' as const, value: 'Rate limited by provider' };
          }
          return undefined;
        }
      }

      const undiciFetch = vi.fn(
        async () =>
          new Response(
            '{"error":{"code":"RATE_LIMIT_EXCEEDED","message":"Rate limited"}}',
            { status: 500 }
          )
      );
      setPorts(undiciFetch);

      const error = await new RateLimitedRetryProvider()
        .fetch('https://api.example.com/x', { method, body: '{}' })
        .catch((err) => err);

      expect(error).toBeInstanceOf(TestBadBodyError);
      expect(error).not.toBeInstanceOf(SocialRateLimitError);
      expect((error as TestBadBodyError).status).toBe(500);
      expect(undiciFetch).toHaveBeenCalledTimes(1);
    }
  );

  it('still retries an idempotent GET on HTTP 500 with a rate-limit body', async () => {
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"error":"rate limit exceeded"}', { status: 500 })
      )
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    setPorts(undiciFetch);

    const result = await new TestProvider().fetch(
      'https://api.example.com/x',
      { method: 'GET' }
    );

    expect(result.status).toBe(200);
    expect(undiciFetch).toHaveBeenCalledTimes(2);
  });

  it('still retries a non-idempotent POST when a provider maps a non-500 response to retry', async () => {
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"message":"Service Unavailable"}', { status: 503 })
      )
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    setPorts(undiciFetch);

    const result = await new MappedRetryProvider().fetch(
      'https://api.linkedin.com/rest/posts',
      { method: 'POST', body: '{}' }
    );

    expect(result.status).toBe(200);
    expect(undiciFetch).toHaveBeenCalledTimes(2);
  });

  it.each(['GET', 'PUT', 'DELETE'])(
    'still retries an idempotent %s after an HTTP 500',
    async (method) => {
      const undiciFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response('{}', { status: 500 }))
        .mockResolvedValueOnce(new Response('{}', { status: 200 }));
      setPorts(undiciFetch);

      const result = await new TestProvider().fetch(
        'https://api.example.com/x',
        { method }
      );

      expect(result.status).toBe(200);
      expect(undiciFetch).toHaveBeenCalledTimes(2);
    }
  );

  it('still retries a POST after an explicit HTTP 429 rate limit', async () => {
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"error":"rate limit exceeded"}', { status: 429 })
      )
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    setPorts(undiciFetch);

    const result = await new TestProvider().fetch(
      'https://api.example.com/x',
      { method: 'POST', body: '{}' }
    );

    expect(result.status).toBe(200);
    expect(undiciFetch).toHaveBeenCalledTimes(2);
  });

  it('preserves non-2xx responses for SDK transports', async () => {
    const response = new Response('{"error":"invalid_grant"}', {
      status: 400,
    });
    setPorts(vi.fn(async () => response));

    await expect(
      (new TestProvider() as any).fetchRaw('https://api.example.com/x')
    ).resolves.toBe(response);
    await expect(response.text()).resolves.toBe('{"error":"invalid_grant"}');
  });

  it('honours a per-call timeoutMs instead of the 30s default', async () => {
    setPorts(
      vi.fn(
        (_url: string, init: any) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            );
          })
      )
    );

    await expect(
      new TestProvider().fetch('https://api.example.com/x', {
        timeoutMs: 20,
      } as any)
    ).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'Outbound request to https://api.example.com/x timed out after 20ms',
    });
  });

  it('strips the transport-only timeoutMs from the request init', async () => {
    const undiciFetch = vi.fn(
      async () => new Response('{}', { status: 200 })
    );
    setPorts(undiciFetch);

    await new TestProvider().fetch('https://api.example.com/x', {
      timeoutMs: 60_000,
      headers: { 'x-test': '1' },
    } as any);

    const init = undiciFetch.mock.calls[0][1] as any;
    expect(init.timeoutMs).toBeUndefined();
    expect(init.headers).toEqual({ 'x-test': '1' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('validates every redirect hop and preserves the VPN dispatcher', async () => {
    const vpnDispatcher = { vpn: true };
    const targetUrl = 'https://cdn.example.com/image.png';
    const isSafePublicHttpsUrl = vi.fn(async () => true);
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: targetUrl },
        })
      )
      .mockResolvedValueOnce(new Response('image', { status: 200 }));
    setPorts(undiciFetch, vpnDispatcher, isSafePublicHttpsUrl);

    const response = await new TestProvider().fetch(
      'https://media.example.com/image.png',
      { validateRedirects: true } as any
    );

    expect(response.status).toBe(200);
    expect(isSafePublicHttpsUrl).toHaveBeenNthCalledWith(
      1,
      'https://media.example.com/image.png'
    );
    expect(isSafePublicHttpsUrl).toHaveBeenNthCalledWith(2, targetUrl);
    expect(undiciFetch).toHaveBeenCalledTimes(2);
    for (const [, init] of undiciFetch.mock.calls) {
      expect(init).toMatchObject({
        dispatcher: vpnDispatcher,
        redirect: 'manual',
      });
      expect(init.validateRedirects).toBeUndefined();
    }
    expect(undiciFetch.mock.calls[1][0]).toBe(targetUrl);
  });

  it('validates every redirect hop for VPN requests without validateRedirects', async () => {
    const vpnDispatcher = { vpn: true };
    const privateUrl = 'https://service.vpn.internal/internal';
    const isSafePublicHttpsUrl = vi.fn(
      async (url: string) => url !== privateUrl
    );
    const undiciFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 307,
          headers: { location: privateUrl },
        })
    );
    setPorts(undiciFetch, vpnDispatcher, isSafePublicHttpsUrl);

    await expect(
      new TestProvider().fetch('https://attacker.example/api/v1/statuses', {
        method: 'POST',
        body: 'hello',
      })
    ).rejects.toThrow('Blocked URL');

    // The initial request must be manual and the private hop must never be sent.
    expect(undiciFetch).toHaveBeenCalledTimes(1);
    expect(undiciFetch.mock.calls[0][1]).toMatchObject({
      dispatcher: vpnDispatcher,
      redirect: 'manual',
    });
    expect(isSafePublicHttpsUrl).toHaveBeenNthCalledWith(
      1,
      'https://attacker.example/api/v1/statuses'
    );
    expect(isSafePublicHttpsUrl).toHaveBeenNthCalledWith(2, privateUrl);
  });

  it.each([
    [303, 'POST'],
    [302, 'POST'],
    [301, 'POST'],
    [303, 'PUT'],
  ])(
    'follows a VPN %i after %s as a body-less GET, like fetch',
    async (status, method) => {
      const vpnDispatcher = { vpn: true };
      const targetUrl = 'https://api.example.com/next';
      const undiciFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status,
            headers: { location: targetUrl },
          })
        )
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      setPorts(undiciFetch, vpnDispatcher);

      await new TestProvider().fetch('https://api.example.com/start', {
        method,
        body: '{"status":"hi"}',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer t',
        },
      } as any);

      expect(undiciFetch).toHaveBeenCalledTimes(2);
      expect(undiciFetch.mock.calls[1][1]).toMatchObject({
        method: 'GET',
        body: undefined,
      });
      expect(undiciFetch.mock.calls[1][1].headers).toEqual({
        Authorization: 'Bearer t',
      });
    }
  );

  it('keeps the method and body on a VPN 307', async () => {
    const vpnDispatcher = { vpn: true };
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: 'https://api.example.com/next' },
        })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    setPorts(undiciFetch, vpnDispatcher);

    await new TestProvider().fetch('https://api.example.com/start', {
      method: 'POST',
      body: 'hello',
    } as any);

    expect(undiciFetch).toHaveBeenCalledTimes(2);
    expect(undiciFetch.mock.calls[1][1]).toMatchObject({
      method: 'POST',
      body: 'hello',
    });
  });

  it('stops a VPN redirect chain after five hops', async () => {
    const vpnDispatcher = { vpn: true };
    let hop = 0;
    const undiciFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: `https://api.example.com/hop-${++hop}` },
        })
    );
    setPorts(undiciFetch, vpnDispatcher);

    await expect(
      new TestProvider().fetch('https://api.example.com/start')
    ).rejects.toThrow('Too many redirects');
    expect(undiciFetch).toHaveBeenCalledTimes(6);
  });

  it('strips credential headers on a cross-origin redirect hop', async () => {
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://b.example.com/y' },
        })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    setPorts(undiciFetch);

    await new TestProvider().fetch('https://a.example.com/x', {
      validateRedirects: true,
      headers: { Authorization: 'secret', 'x-trace': '1' },
    } as any);

    expect(undiciFetch).toHaveBeenCalledTimes(2);
    expect(undiciFetch.mock.calls[0][1].headers).toEqual({
      Authorization: 'secret',
      'x-trace': '1',
    });
    expect(undiciFetch.mock.calls[1][0]).toBe('https://b.example.com/y');
    expect(undiciFetch.mock.calls[1][1].headers).toEqual({ 'x-trace': '1' });
  });

  it.each([
    [
      'a Headers instance',
      () => new Headers({ Authorization: 'secret', 'x-trace': '1' }),
    ],
    [
      'an array of pairs',
      () => [['Authorization', 'secret'], ['x-trace', '1']] as [string, string][],
    ],
  ])(
    'strips credential headers from %s on a cross-origin hop',
    async (_label, makeHeaders) => {
      const undiciFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: 'https://b.example.com/y' },
          })
        )
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      setPorts(undiciFetch);

      await new TestProvider().fetch('https://a.example.com/x', {
        validateRedirects: true,
        headers: makeHeaders(),
      } as any);

      expect(undiciFetch).toHaveBeenCalledTimes(2);
      expect(undiciFetch.mock.calls[1][1].headers).toEqual({ 'x-trace': '1' });
    }
  );

  it('keeps credential headers on a same-origin redirect hop', async () => {    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: '/y' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    setPorts(undiciFetch);

    await new TestProvider().fetch('https://a.example.com/x', {
      validateRedirects: true,
      headers: { authorization: 'secret' },
    } as any);

    expect(undiciFetch).toHaveBeenCalledTimes(2);
    expect(undiciFetch.mock.calls[1][0]).toBe('https://a.example.com/y');
    expect(undiciFetch.mock.calls[1][1].headers).toEqual({
      authorization: 'secret',
    });
  });

  it('redacts access_token from the timeout message when no identifier is supplied', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    setPorts(vi.fn(async () => { throw timeout; }));

    const err = await new TestProvider()
      .fetch('https://graph.threads.net/v1.0/123/threads?media_type=IMAGE&access_token=SECRET123', {
        method: 'POST',
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('Outbound request to');
    expect(err.message).toContain('timed out after');
    expect(err.message).not.toContain('SECRET123');
    expect(err.message).toContain('access_token=[REDACTED]');
  });

  it('uses the supplied identifier instead of the URL in timeout messages', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    setPorts(vi.fn(async () => { throw timeout; }));

    const err = await new TestProvider()
      .fetch('https://graph.threads.net/v1.0/123/threads?access_token=SECRET123', {}, 'threads')
      .catch((e) => e);

    expect(err.message).toBe(
      'Outbound request to threads timed out after 30000ms'
    );
    expect(err.message).not.toContain('SECRET123');
  });
});


function setDimensionPorts(
  readOrFetch: any,
  metadata = async () => ({ width: 400, height: 300 })
) {
  setSocialFetchPorts({
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl: async () => true,
    undiciFetch: vi.fn(),
    RefreshTokenError: class RefreshTokenError extends Error {} as any,
    BadBodyError: TestBadBodyError as any,
    timer: async () => undefined,
    sharp: () => ({ metadata }),
    readOrFetch,
    safeFetch: vi.fn() as any,
  });
}

describe('SocialAbstract image dimensions', () => {
  it('reuses successful dimensions by resolved path', async () => {
    const readOrFetch = vi.fn(async () => Buffer.from('image'));
    setDimensionPorts(readOrFetch);
    const previousFrontendUrl = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://frontend.test';

    try {
      const provider = new TestProvider();
      await expect(provider.dimensions('uploads/image.png')).resolves.toEqual({
        width: 400,
        height: 300,
      });
      await provider.dimensions('uploads/image.png');

      expect(readOrFetch).toHaveBeenCalledTimes(1);
      expect(readOrFetch).toHaveBeenCalledWith(
        'https://frontend.test/uploads/image.png'
      );
    } finally {
      if (previousFrontendUrl === undefined) {
        delete process.env.FRONTEND_URL;
      } else {
        process.env.FRONTEND_URL = previousFrontendUrl;
      }
    }
  });

  it('coalesces concurrent reads of the same image', async () => {
    let resolveRead!: (value: Buffer) => void;
    const readOrFetch = vi.fn(
      () => new Promise<Buffer>((resolve) => (resolveRead = resolve))
    );
    setDimensionPorts(readOrFetch);
    const provider = new TestProvider();
    const first = provider.dimensions('https://media.test/image.png');
    const second = provider.dimensions('https://media.test/image.png');

    expect(readOrFetch).toHaveBeenCalledTimes(1);
    resolveRead(Buffer.from('image'));
    await expect(first).resolves.toEqual({ width: 400, height: 300 });
    await expect(second).resolves.toEqual({ width: 400, height: 300 });
  });

  it('expires cached dimensions', async () => {
    vi.useFakeTimers();
    try {
      const readOrFetch = vi.fn(async () => Buffer.from('image'));
      setDimensionPorts(readOrFetch);
      const provider = new TestProvider();
      await provider.dimensions('https://media.test/image.png');
      await provider.dimensions('https://media.test/image.png');
      expect(readOrFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1);
      await provider.dimensions('https://media.test/image.png');
      expect(readOrFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts the oldest entry and keeps different paths independent', async () => {
    const readOrFetch = vi.fn(async () => Buffer.from('image'));
    setDimensionPorts(readOrFetch);
    const provider = new TestProvider();
    for (let index = 0; index < 101; index += 1) {
      await provider.dimensions(`https://media.test/${index}.png`);
    }
    expect(readOrFetch).toHaveBeenCalledTimes(101);

    await provider.dimensions('https://media.test/0.png');
    expect(readOrFetch).toHaveBeenCalledTimes(102);
    await provider.dimensions('https://media.test/100.png');
    expect(readOrFetch).toHaveBeenCalledTimes(102);
  });

  it('does not cache failed reads', async () => {
    const readOrFetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue(Buffer.from('image'));
    setDimensionPorts(readOrFetch);
    const provider = new TestProvider();

    await expect(
      provider.dimensions('https://media.test/image.png')
    ).rejects.toThrow('temporary failure');
    await expect(
      provider.dimensions('https://media.test/image.png')
    ).resolves.toEqual({ width: 400, height: 300 });
    expect(readOrFetch).toHaveBeenCalledTimes(2);
  });
});
