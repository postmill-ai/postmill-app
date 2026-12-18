import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { ThreadsProvider } from './social.adapter';

describe('ThreadsProvider.checkLoaded', () => {
  let provider: ThreadsProvider;

  beforeEach(() => {
    vi.useFakeTimers();
    provider = new ThreadsProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mockFetchForStatuses = (statuses: string[]) => {
    let index = 0;
    return vi.fn(async () => ({
      json: async () => ({
        status: statuses[index++] || 'PENDING',
        id: 'err-id',
        error_message: 'boom',
      }),
    }));
  };

  it('returns true once the container status becomes FINISHED', async () => {
    (provider as any).fetch = mockFetchForStatuses(['PENDING', 'FINISHED']);

    const promise = (provider as any).checkLoaded('container-1', 'token');
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(promise).resolves.toBe(true);
    expect((provider as any).fetch).toHaveBeenCalledTimes(2);
  });

  it('throws the container id when the API reports ERROR', async () => {
    (provider as any).fetch = mockFetchForStatuses(['ERROR']);

    await expect(
      (provider as any).checkLoaded('container-2', 'token')
    ).rejects.toThrow('err-id');
  });

  it('terminates after a bounded number of attempts when status stays PENDING', async () => {
    const fetchMock = vi.fn(async () => ({
      json: async () => ({ status: 'PENDING', id: 'err-id' }),
    }));
    (provider as any).fetch = fetchMock;

    // Attach the catch handler before advancing timers so the rejection is never
    // observed as unhandled.
    const promise = (provider as any)
      .checkLoaded('container-3', 'token')
      .then(
        () => {
          throw new Error('checkLoaded should have rejected');
        },
        (err: Error) => err
      );

    // 60 attempts × 2200 ms plus a small buffer — enough for every sleep.
    await vi.advanceTimersByTimeAsync(60 * 2200 + 1000);

    const err = await promise;
    expect(err.message).toMatch(
      /Threads media container container-3 did not finish processing after 60 attempts/
    );
    expect(fetchMock).toHaveBeenCalledTimes(60);
  });
});

describe('ThreadsProvider media container timeout redaction', () => {
  const timeoutError = () =>
    Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    });

  const installFetch = (undiciFetch: any) => {
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch,
      RefreshTokenError: class RefreshTokenError extends Error {} as any,
      BadBodyError: class BadBodyError extends Error {} as any,
      timer: async () => undefined,
      sharp: undefined,
      readOrFetch: async () => Buffer.from(''),
      safeFetch: vi.fn() as any,
    });
  };

  it('does not leak the access token when a single-media container request times out', async () => {
    installFetch(vi.fn(async () => { throw timeoutError(); }));
    const provider = new ThreadsProvider();

    const err = await (provider as any)
      .createSingleMediaContent('user-1', 'SECRET_ACCESS_TOKEN', { path: 'https://cdn.example.com/a.jpg' }, 'hello')
      .catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Outbound request to threads timed out after/);
    expect(err.message).not.toContain('SECRET_ACCESS_TOKEN');
    expect(err.message).not.toContain('access_token');
  });

  it('does not leak the access token when a carousel container request times out', async () => {
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'child-1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'child-2' }), { status: 200 }))
      .mockRejectedValueOnce(timeoutError());
    installFetch(undiciFetch);
    const provider = new ThreadsProvider();
    (provider as any).checkLoaded = vi.fn(async () => true);

    const err = await (provider as any)
      .createCarouselContent(
        'user-1',
        'SECRET_ACCESS_TOKEN',
        [{ path: 'https://cdn.example.com/a.jpg' }, { path: 'https://cdn.example.com/b.jpg' }],
        'hello'
      )
      .catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Outbound request to threads timed out after/);
    expect(err.message).not.toContain('SECRET_ACCESS_TOKEN');
    expect(err.message).not.toContain('access_token');
  });
});
