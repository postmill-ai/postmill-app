import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  getDispatcher: vi.fn(),
  isSafeUrl: vi.fn(),
}));

vi.mock('undici', () => ({ fetch: mocks.fetch }));
vi.mock('./webhook.url.validator', () => ({
  isSafePublicHttpsUrl: mocks.isSafeUrl,
}));
vi.mock('./ssrf.safe.dispatcher', () => ({
  getSsrfSafeDispatcher: mocks.getDispatcher,
}));

import { safeFetch } from './safe.fetch';

describe('safeFetch IP family selection', () => {
  beforeEach(() => {
    mocks.fetch.mockReset().mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Map(),
    });
    mocks.getDispatcher.mockReset().mockImplementation((ipFamily) => ({ ipFamily }));
    mocks.isSafeUrl.mockReset().mockResolvedValue(true);
  });

  it('uses the family dispatcher and strips custom options before undici', async () => {
    await safeFetch('https://api.provider.example/generate', {
      method: 'POST',
      ipFamily: 4,
      timeoutMs: 1_000,
    });

    expect(mocks.getDispatcher).toHaveBeenCalledWith(4);
    const init = mocks.fetch.mock.calls[0][1];
    expect(init.dispatcher).toEqual({ ipFamily: 4 });
    expect(init.method).toBe('POST');
    expect(init).not.toHaveProperty('ipFamily');
    expect(init).not.toHaveProperty('timeoutMs');
  });

  it('keeps the default dispatcher when no family is requested', async () => {
    await safeFetch('https://api.provider.example/generate');

    expect(mocks.getDispatcher).toHaveBeenCalledWith(undefined);
    expect(mocks.fetch.mock.calls[0][1].dispatcher).toEqual({
      ipFamily: undefined,
    });
  });

  it('uses only the caller signal when the built-in timeout is explicitly disabled', async () => {
    const caller = new AbortController();

    await safeFetch('https://api.provider.example/generate', {
      timeoutMs: 0,
      signal: caller.signal,
    });

    expect(mocks.fetch.mock.calls[0][1].signal).toBe(caller.signal);
  });

  it('still combines a caller signal with a timeout when no override is requested', async () => {
    const caller = new AbortController();

    await safeFetch('https://api.provider.example/generate', { signal: caller.signal });

    expect(mocks.fetch.mock.calls[0][1].signal).not.toBe(caller.signal);
  });

  it('keeps the default timeout when the override is requested without a caller signal', async () => {
    await safeFetch('https://api.provider.example/generate', { timeoutMs: 0 });

    expect(mocks.fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('forwards the loopback-store option only to URL validation', async () => {
    await safeFetch('http://127.0.0.1:4200/api', { allowLoopbackHttp: true });

    expect(mocks.isSafeUrl).toHaveBeenCalledWith('http://127.0.0.1:4200/api', { allowLoopbackHttp: true });
    expect(mocks.fetch.mock.calls[0][1]).not.toHaveProperty('allowLoopbackHttp');
  });

  it('still blocks unsafe URLs before dispatching a family-selected request', async () => {
    mocks.isSafeUrl.mockResolvedValue(false);

    await expect(
      safeFetch('https://api.provider.example/generate', { ipFamily: 4 }),
    ).rejects.toThrow('Blocked URL');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
