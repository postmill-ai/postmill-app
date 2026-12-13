import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const makeResponse = (status: number, body: Record<string, unknown> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// Before the fix, `afterRequest` returning false (the handled 402/406/NO_WORKSPACE
// refusals) made the wrapper return `new Promise(() => {})`, so this race never
// settled and the whole save batch hung. Racing a timer keeps the regression
// legible instead of hanging the suite.
const settleWithin = async <T>(promise: Promise<T>, ms = 100): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('fetch never settled')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

describe('customFetch handled refusals', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['402 accepted Move to billing', 402, { message: 'Limit reached.' }],
    ['406 finish trial', 406, { message: 'Finish the trial.' }],
    ['403 NO_WORKSPACE', 403, { error: 'NO_WORKSPACE' }],
  ])('settles with the response when afterRequest handles a %s', async (_label, status, body) => {
    const response = makeResponse(status, body);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const handled = vi.fn().mockResolvedValue(false);
    const refusedFetch = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => handled(),
    });

    const settled = await settleWithin(
      refusedFetch('/files/save-media', { method: 'POST' })
    );

    expect(handled).toHaveBeenCalledTimes(1);
    // The caller receives the refusal so it can guard on `ok` and report it.
    expect(settled).toBe(response);
    expect(settled.ok).toBe(false);
    expect(settled.status).toBe(status);
  });

  it('keeps the refusal body readable for the caller', async () => {
    // LayoutContext clones before it reads the payment message, so the caller's
    // `.json()` must still parse the refusal envelope.
    const response = makeResponse(402, { message: 'Hosted storage limit reached.' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const refusedFetch = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async (_url, _options, current) => {
        await current.clone().json();
        return false;
      },
    });

    const settled = await settleWithin(
      refusedFetch('/files/save-media', { method: 'POST' })
    );

    await expect(settled.json()).resolves.toEqual({
      message: 'Hosted storage limit reached.',
    });
  });

  it('returns the response unchanged when afterRequest keeps the caller in the flow', async () => {
    const response = makeResponse(200, { id: 'media-1' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const plainFetch = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => true,
    });

    await expect(
      settleWithin(plainFetch('/files/save-media', { method: 'POST' }))
    ).resolves.toBe(response);
  });

  it('returns the response when no afterRequest hook is configured', async () => {
    const response = makeResponse(200, { id: 'media-1' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const bareFetch = customFetch({ baseUrl: 'https://api.postmill.test' });

    await expect(
      settleWithin(bareFetch('/files/save-media', { method: 'POST' }))
    ).resolves.toBe(response);
  });
});
