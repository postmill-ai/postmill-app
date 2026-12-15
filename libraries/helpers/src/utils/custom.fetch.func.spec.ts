import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// The bug this guards is a promise that never settles. Racing it against a
// macrotask keeps the failure fast and explicit instead of waiting for the
// suite timeout.
const settlesWithin = async <T,>(promise: Promise<T>, ms = 250) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  const result = await Promise.race([promise, timeout]);
  if (timer) clearTimeout(timer);
  return result;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('customFetch afterRequest settlement', () => {
  it('resolves with the response when afterRequest accepts it', async () => {
    const response = jsonResponse(200, { ok: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const afterRequest = vi.fn().mockResolvedValue(true);
    const fetchFn = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest,
    });

    await expect(fetchFn('/files/save-media')).resolves.toBe(response);
    expect(afterRequest).toHaveBeenCalledWith(
      '/files/save-media',
      {},
      response
    );
  });

  it('settles with a handled refusal instead of hanging when afterRequest returns false', async () => {
    // The "Move to billing" branch of a 402 returns false after opening the
    // billing tab. The request must still settle so the caller can release its
    // composer lock and observe the non-OK status.
    const response = jsonResponse(402, { message: 'Storage cap reached' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const fetchFn = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest: async () => false,
    });

    const result = await settlesWithin(fetchFn('/files/save-media'));

    expect(result).not.toBe('timeout');
    expect(result).toBe(response);
    expect((result as Response).ok).toBe(false);
    expect((result as Response).status).toBe(402);
    await expect((result as Response).json()).resolves.toEqual({
      message: 'Storage cap reached',
    });
  });

  it('leaves the body readable after afterRequest inspects the envelope', async () => {
    // The "Dismiss" branch of a 402 clones the body. The caller still gets the
    // refusal response (and must check `ok` before treating it as payload).
    const response = jsonResponse(402, { message: 'Storage cap reached' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const fetchFn = customFetch({
      baseUrl: 'http://backend.test',
      afterRequest: async (_url, _options, res) => {
        await res.clone().json();
        return true;
      },
    });

    const result = await settlesWithin(fetchFn('/files/save-media'));

    expect(result).toBe(response);
    expect((result as Response).ok).toBe(false);
    await expect((result as Response).json()).resolves.toEqual({
      message: 'Storage cap reached',
    });
  });

  it('resolves normally when there is no afterRequest hook', async () => {
    const response = jsonResponse(200, { ok: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const fetchFn = customFetch({ baseUrl: 'http://backend.test' });

    await expect(fetchFn('/providers/catalog')).resolves.toBe(response);
  });
});
