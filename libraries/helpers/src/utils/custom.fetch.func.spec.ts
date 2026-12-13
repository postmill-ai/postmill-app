import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const jsonResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// The old wrapper returned `new Promise(() => {})` when `afterRequest` returned
// false, so a regression would hang this suite instead of failing it. Racing a
// timer keeps the failure legible.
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

describe('customFetch afterRequest', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('settles with the 402 response after "Move to billing"', async () => {
    const response = jsonResponse(402, {
      message: 'Your plan has reached its storage limit.',
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const moveToBilling = vi.fn((_message: string) => false);
    const fetchWithBilling = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async (_url, _options, observed) => {
        if (observed.status !== 402) return true;
        // LayoutContext reads the message for the dialog, opens /billing in a
        // new tab, then returns false.
        const { message } = await observed.json();
        return moveToBilling(message);
      },
    });

    const settled = await settleWithin(
      fetchWithBilling('/files/save-media', { method: 'POST' })
    );

    expect(moveToBilling).toHaveBeenCalledWith(
      'Your plan has reached its storage limit.'
    );
    expect(settled).toBe(response);
  });

  it('settles with the 406 response after the trial dialog is dismissed', async () => {
    const response = jsonResponse(406, { message: 'Trial required' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const fetchWithTrialDialog = customFetch({
      baseUrl: 'https://api.postmill.test',
      // Any false result used to withhold the response forever.
      afterRequest: async () => false,
    });

    await expect(
      settleWithin(fetchWithTrialDialog('/files/save-media', { method: 'POST' }))
    ).resolves.toBe(response);
  });

  it('settles with the 403 NO_WORKSPACE response', async () => {
    const response = jsonResponse(403, { error: 'NO_WORKSPACE' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const fetchWithWorkspaceRedirect = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => false,
    });

    await expect(
      settleWithin(
        fetchWithWorkspaceRedirect('/files/save-media', { method: 'POST' })
      )
    ).resolves.toBe(response);
  });

  it('leaves the refusal body readable for the caller after the handler reads it', async () => {
    const response = jsonResponse(402, { message: 'Payment required' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const fetchWithDialog = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async (_url, _options, observed) => {
        // The dialog consumes its copy of the message.
        await observed.json();
        return false;
      },
    });

    const settled = await settleWithin(
      fetchWithDialog('/files/save-media', { method: 'POST' })
    );

    await expect(settled.json()).resolves.toEqual({
      message: 'Payment required',
    });
  });

  it('does not clone a successful response', async () => {
    const response = jsonResponse(200, { id: 'saved' });
    const clone = vi.spyOn(response, 'clone');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const fetchOk = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => true,
    });

    await settleWithin(fetchOk('/files/save-media', { method: 'POST' }));

    expect(clone).not.toHaveBeenCalled();
  });

  it('returns the response when no afterRequest is configured', async () => {
    const response = jsonResponse(200, { id: 'saved' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const plainFetch = customFetch({ baseUrl: 'https://api.postmill.test' });

    await expect(
      settleWithin(plainFetch('/files/save-media', { method: 'POST' }))
    ).resolves.toBe(response);
  });
});
