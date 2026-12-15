import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const makeResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// Before the fix the wrapper returned `new Promise(() => {})` when
// `afterRequest` returned false (the payment / trial / no-workspace dialogs),
// so this assertion itself would never run and the suite would hang. Racing a
// timer keeps that failure legible and fails fast instead of timing out CI.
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

  it('returns the response for a handled redirect without a caller body read', async () => {
    const response = makeResponse(403, { error: 'NO_WORKSPACE' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const fetchWithRedirect = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => false,
    });

    await expect(
      settleWithin(fetchWithRedirect('/user/self', { method: 'GET' }))
    ).resolves.toBe(response);
  });
});
