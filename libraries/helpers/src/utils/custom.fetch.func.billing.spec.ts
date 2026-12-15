import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const jsonResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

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

describe('customFetch afterRequest settlement', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('settles the save-media response after Move to billing handled a 402', async () => {
    const response = jsonResponse(402, {
      message: 'Hosted storage limit reached.',
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const afterRequest = vi.fn(
      async (_url: string, _options: RequestInit, current: Response) => {
        // layout.context reads the server message from a clone, opens billing,
        // and returns false because the refusal is already handled.
        expect(await current.clone().json()).toEqual({
          message: 'Hosted storage limit reached.',
        });
        return false;
      }
    );

    const http = customFetch({
      baseUrl: 'https://backend.test',
      afterRequest,
    });

    const settled = await settleWithin(
      http('/files/save-media', {
        method: 'POST',
        settleOnHandledResponse: true,
      })
    );

    expect(afterRequest).toHaveBeenCalledTimes(1);
    expect(settled).toBe(response);
    expect(settled.ok).toBe(false);
    // The caller still owns the body, so it can classify the failed save.
    await expect(settled.json()).resolves.toEqual({
      message: 'Hosted storage limit reached.',
    });
  });

  it('settles a handled 406 trial refusal instead of withholding it', async () => {
    const response = jsonResponse(406, { message: 'Finish the trial.' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const http = customFetch({
      baseUrl: 'https://backend.test',
      afterRequest: async () => false,
    });

    await expect(
      settleWithin(
        http('/files/save-media', {
          method: 'POST',
          settleOnHandledResponse: true,
        })
      )
    ).resolves.toBe(response);
  });

  it('keeps withholding handled responses for callers that did not opt in', async () => {
    // Policy-gated mutations (webhook create, campaign archive, ...) show a
    // success toast without inspecting response.ok. The legacy withhold must
    // stay their default: settling a handled 402 there would confirm a write
    // the server refused.
    const response = jsonResponse(402, { message: 'Plan limit reached.' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const http = customFetch({
      baseUrl: 'https://backend.test',
      afterRequest: async () => false,
    });

    await expect(
      settleWithin(http('/webhooks', { method: 'POST' }), 100)
    ).rejects.toThrow('fetch never settled');
  });

  it('returns successful responses unchanged', async () => {
    const response = jsonResponse(200, { id: 'file-1' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const http = customFetch({
      baseUrl: 'https://backend.test',
      afterRequest: async () => true,
    });

    await expect(settleWithin(http('/files/save-media'))).resolves.toBe(
      response
    );
  });
});
