import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const makeResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// A regression here used to return `new Promise(() => {})`, so the assertion
// itself never ran and the suite hung. Failing fast keeps that failure legible.
const settleWithin = async <T>(promise: Promise<T>, ms = 100): Promise<T> => {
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

describe('customFetch afterRequest', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('settles with the 402 response after the user chooses "Move to billing"', async () => {
    const response = makeResponse(402, {
      message: 'Your plan has reached its video export limit.',
    });
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);

    const moveToBilling = vi.fn((_message: string) => false);
    const fetchWithBilling = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async (_url, _options, current) => {
        if (current.status !== 402) return true;
        // LayoutContext clones the body for the dialog message, opens /billing
        // in a new tab, then returns false.
        const { message } = await current.clone().json();
        return moveToBilling(message);
      },
    });

    const settled = await settleWithin(
      fetchWithBilling('/media/designs/render-video', { method: 'POST' })
    );

    expect(moveToBilling).toHaveBeenCalledWith(
      'Your plan has reached its video export limit.'
    );
    expect(settled).toBe(response);
    await expect(settled.json()).resolves.toEqual({
      message: 'Your plan has reached its video export limit.',
    });
  });

  it('returns the response when afterRequest keeps the caller in the flow', async () => {
    const response = makeResponse(402, { message: 'Limit reached' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const fetchWithDismiss = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => true,
    });

    await expect(
      settleWithin(fetchWithDismiss('/brands', { method: 'POST' }))
    ).resolves.toBe(response);
  });
});
