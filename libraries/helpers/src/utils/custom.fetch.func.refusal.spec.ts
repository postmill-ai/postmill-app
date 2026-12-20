import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const makeResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// The wrapper used to return `new Promise(() => {})` when `afterRequest`
// returned false. Racing a timer turns that regression into a legible failure
// instead of a hung suite.
const settleWithin = async <T>(promise: Promise<T>, ms = 500): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('fetch never settled')),
          ms
        );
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

  it('settles with the 402 response after the user accepts the billing dialog', async () => {
    const response = makeResponse(402, {
      message: 'Hosted storage limit reached.',
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const handler = vi.fn(
      async (_url: string, _options: RequestInit, current: Response) => {
        // layout.context reads the message through a clone before opening
        // /billing, then returns false because it already handled the refusal.
        const { message } = await current.clone().json();
        expect(message).toBe('Hosted storage limit reached.');
        return false;
      }
    );

    const http = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: handler,
    });

    const settled = await settleWithin(
      http('/files/save-media', { method: 'POST' })
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(settled).toBe(response);
    expect(settled.ok).toBe(false);
    // The caller still needs the body to explain the refused save.
    await expect(settled.json()).resolves.toEqual({
      message: 'Hosted storage limit reached.',
    });
  });

  it('settles with the 406 response when the trial dialog is declined', async () => {
    const response = makeResponse(406, { message: 'Finish the trial.' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const http = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => false,
    });

    const settled = await settleWithin(
      http('/files/save-media', { method: 'POST' })
    );

    expect(settled).toBe(response);
    expect(settled.status).toBe(406);
  });

  it('settles with the 403 NO_WORKSPACE response before the redirect', async () => {
    const response = makeResponse(403, { error: 'NO_WORKSPACE' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const http = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => false,
    });

    const settled = await settleWithin(
      http('/files/save-media', { method: 'POST' })
    );

    expect(settled).toBe(response);
    expect(settled.status).toBe(403);
    await expect(settled.json()).resolves.toEqual({ error: 'NO_WORKSPACE' });
  });

  it('still settles and returns the response when the handler keeps the flow', async () => {
    const response = makeResponse(200, { id: 'file-1', path: '/media/file-1' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const http = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => true,
    });

    await expect(
      settleWithin(http('/files/save-media', { method: 'POST' }))
    ).resolves.toBe(response);
  });

  it('returns the response when no handler is configured', async () => {
    const response = makeResponse(200, { id: 'file-1' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const http = customFetch({ baseUrl: 'https://api.postmill.test' });

    await expect(settleWithin(http('/files/save-media'))).resolves.toBe(
      response
    );
  });
});
