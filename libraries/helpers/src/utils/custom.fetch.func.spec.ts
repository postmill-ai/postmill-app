import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from './custom.fetch.func';

const makeResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// A handled refusal used to return `new Promise(() => {})`, so an assertion on
// the resolved value never ran and the suite hung. Racing a timer turns the
// regression into a legible failure instead of a timeout.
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

describe('customFetch afterRequest', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('settles with the response after the user accepts the 402 payment prompt', async () => {
    const response = makeResponse(402, {
      message: 'Hosted storage limit reached.',
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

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
      fetchWithBilling('/files/save-media', { method: 'POST' })
    );

    expect(moveToBilling).toHaveBeenCalledWith('Hosted storage limit reached.');
    expect(settled).toBe(response);
    expect(settled.ok).toBe(false);
    await expect(settled.json()).resolves.toEqual({
      message: 'Hosted storage limit reached.',
    });
  });

  it('settles with the response after the 406 finish-trial dialog is dismissed', async () => {
    const response = makeResponse(406, { message: 'Finish the trial.' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const finishTrialDialog = vi.fn((_status: number) => false);
    const fetchWithTrial = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async (_url, _options, current) => {
        if (current.status !== 406) return true;
        return finishTrialDialog(current.status);
      },
    });

    const settled = await settleWithin(
      fetchWithTrial('/files/save-media', { method: 'POST' })
    );

    expect(finishTrialDialog).toHaveBeenCalledWith(406);
    expect(settled).toBe(response);
    expect(settled.ok).toBe(false);
    await expect(settled.json()).resolves.toEqual({
      message: 'Finish the trial.',
    });
  });

  it('settles with the response after a 403 NO_WORKSPACE redirect', async () => {
    const response = makeResponse(403, { error: 'NO_WORKSPACE' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const redirect = vi.fn((_error: string) => false);
    const fetchWithWorkspace = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async (_url, _options, current) => {
        if (current.status !== 403) return true;
        const { error } = await current.clone().json();
        return redirect(error);
      },
    });

    const settled = await settleWithin(
      fetchWithWorkspace('/files/save-media', { method: 'POST' })
    );

    expect(redirect).toHaveBeenCalledWith('NO_WORKSPACE');
    expect(settled).toBe(response);
    expect(settled.ok).toBe(false);
    await expect(settled.json()).resolves.toEqual({ error: 'NO_WORKSPACE' });
  });

  it('returns a successful response when afterRequest keeps the caller in the flow', async () => {
    const response = makeResponse(200, { id: 'file-1', path: '/media/file-1' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const fetchInFlow = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => true,
    });

    await expect(
      settleWithin(fetchInFlow('/files/save-media', { method: 'POST' }))
    ).resolves.toBe(response);
  });

  it('returns the response when no afterRequest is configured', async () => {
    const response = makeResponse(402, { message: 'Limit reached' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const plainFetch = customFetch({
      baseUrl: 'https://api.postmill.test',
    });

    await expect(settleWithin(plainFetch('/files/save-media'))).resolves.toBe(
      response
    );
  });

  it('waits for afterRequest side effects before settling', async () => {
    const response = makeResponse(402, { message: 'Limit reached.' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseHandler!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const events: string[] = [];

    const fetchWithSlowHandler = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => {
        events.push('handler-start');
        markStarted();
        await gate;
        events.push('handler-end');
        return false;
      },
    });

    const pending = fetchWithSlowHandler('/files/save-media', {
      method: 'POST',
    }).then((settled) => {
      events.push('caller-resumed');
      return settled;
    });

    await started;
    expect(events).toEqual(['handler-start']);
    releaseHandler();

    await expect(settleWithin(pending)).resolves.toBe(response);
    expect(events).toEqual([
      'handler-start',
      'handler-end',
      'caller-resumed',
    ]);
  });
});
