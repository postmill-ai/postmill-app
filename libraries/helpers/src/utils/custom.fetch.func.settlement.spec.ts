import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// A handled refusal used to return `new Promise(() => {})`. Race the call
// against a short timer so a regression fails instead of hanging the suite.
const withTimeout = <T>(promise: Promise<T>, ms = 100) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('fetch never settled')), ms),
    ),
  ]);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('customFetch — afterRequest settlement', () => {
  it('settles with the response when a handled refusal returns false', async () => {
    const response = jsonResponse(402, { message: 'Storage limit reached' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const fetchFn = customFetch({
      baseUrl: '',
      afterRequest: async () => false,
    });

    const settled = await withTimeout(
      fetchFn('/files/save-media', { method: 'POST', body: '{}' }),
    );

    expect(settled).toBe(response);
  });

  it('leaves the refusal body readable for the caller when the handler reads it', async () => {
    const body = { message: 'Storage limit reached' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(402, body)));
    const seen: unknown[] = [];
    const fetchFn = customFetch({
      baseUrl: '',
      // Mirrors LayoutContext's payment dialog: it must read the reason and
      // still leave the caller's copy intact.
      afterRequest: async (_url, _options, response) => {
        seen.push(await response.json());
        return false;
      },
    });

    const settled = await withTimeout(
      fetchFn('/files/save-media', { method: 'POST', body: '{}' }),
    );

    expect(seen).toEqual([body]);
    await expect(settled.json()).resolves.toEqual(body);
  });

  it('returns the response when afterRequest handles it and reports success', async () => {
    const response = jsonResponse(200, { ok: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const fetchFn = customFetch({
      baseUrl: '',
      afterRequest: async () => true,
    });

    await expect(withTimeout(fetchFn('/user/self'))).resolves.toBe(response);
  });

  it('returns the response when there is no afterRequest', async () => {
    const response = jsonResponse(200, { ok: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const fetchFn = customFetch({ baseUrl: '' });

    await expect(withTimeout(fetchFn('/user/self'))).resolves.toBe(response);
  });

  it('does not clone successful responses', async () => {
    const response = jsonResponse(200, { ok: true });
    const clone = vi.spyOn(response, 'clone');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const fetchFn = customFetch({
      baseUrl: '',
      afterRequest: async () => true,
    });

    await withTimeout(fetchFn('/user/self'));

    expect(clone).not.toHaveBeenCalled();
  });
});
