import { describe, it, expect, vi } from 'vitest';
import { SocialAbstract, setSocialFetchPorts } from './social-base';

class TestProvider extends SocialAbstract {
  identifier = 'test';
}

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

function setPorts(undiciFetch: any) {
  setSocialFetchPorts({
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl: async () => true,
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
