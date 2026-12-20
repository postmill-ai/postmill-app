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

  it('settles the composer image-generation request after the user moves to billing', async () => {
    const response = makeResponse(402, {
      message: 'Your plan has reached its image generation limit.',
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const moveToBilling = vi.fn((_message: string) => false);
    const fetchWithBilling = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async (_url, _options, current) => {
        if (current.status !== 402) return true;
        const { message } = await current.clone().json();
        return moveToBilling(message);
      },
    });

    const settled = await settleWithin(
      fetchWithBilling('/media/generate-image-with-prompt', { method: 'POST' })
    );

    expect(moveToBilling).toHaveBeenCalledWith(
      'Your plan has reached its image generation limit.'
    );
    expect(settled).toBe(response);
    expect(settled.ok).toBe(false);
    await expect(settled.json()).resolves.toEqual({
      message: 'Your plan has reached its image generation limit.',
    });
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

  it('leaves the refusal body readable for the caller after the handler reads it', async () => {
    const response = makeResponse(402, { message: 'Payment required' });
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

    expect(settled).toBe(response);
    await expect(settled.json()).resolves.toEqual({
      message: 'Payment required',
    });
  });

  it('does not clone a successful response', async () => {
    const response = makeResponse(200, { id: 'saved' });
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
    const response = makeResponse(402, { message: 'Limit reached' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const plainFetch = customFetch({
      baseUrl: 'https://api.postmill.test',
    });

    await expect(settleWithin(plainFetch('/files/save-media'))).resolves.toBe(
      response
    );
  });

  it.each([
    [402, 'Your plan has reached its storage limit.'],
    [406, 'Finish the trial first'],
    [403, 'No workspace'],
  ])(
    'lets afterRequest read a %i failure body without consuming the caller copy',
    async (status, message) => {
      const response = makeResponse(status, { message });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

      const fetchWithHandler = customFetch({
        baseUrl: 'https://api.postmill.test',
        afterRequest: async (_url, _options, current) => {
          // The wrapper handed the handler its own copy of the failure body.
          await expect(current.json()).resolves.toEqual({ message });
          return false;
        },
      });

      const settled = await settleWithin(
        fetchWithHandler('/files/save-media', { method: 'POST' })
      );

      expect(settled).toBe(response);
      await expect(settled.json()).resolves.toEqual({ message });
    }
  );

  it('does not clone successful responses (streamed downloads stay untouched)', async () => {
    const response = makeResponse(200, { ok: true });
    const clone = vi.spyOn(response, 'clone');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const fetchWithObserver = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async () => true,
    });

    const settled = await settleWithin(
      fetchWithObserver('/media/designs/1/download')
    );

    expect(settled).toBe(response);
    expect(clone).not.toHaveBeenCalled();
    await expect(settled.json()).resolves.toEqual({ ok: true });
  });

  it('settles every save in a batch when one 402 is handled', async () => {
    const saved = makeResponse(200, { id: 'media-1', name: 'a.png' });
    const declined = makeResponse(402, {
      message: 'Your plan has reached its storage limit.',
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(saved)
        .mockResolvedValueOnce(declined)
    );

    const fetchWithBilling = customFetch({
      baseUrl: 'https://api.postmill.test',
      afterRequest: async (_url, _options, current) => {
        if (current.status !== 402) return true;
        await current.json();
        return false;
      },
    });

    // What the Transloadit save-media batch does: one independent call per file.
    const settled = await settleWithin(
      Promise.allSettled([
        fetchWithBilling('/files/save-media', { method: 'POST' }),
        fetchWithBilling('/files/save-media', { method: 'POST' }),
      ])
    );

    expect(settled.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
    const [first, second] = settled as PromiseFulfilledResult<Response>[];
    expect(first.value.ok).toBe(true);
    expect(second.value.ok).toBe(false);
    expect(second.value.status).toBe(402);
    // The wrapper handed the handler a clone; the batch can still read the
    // specific refusal reason for the row that was not saved.
    await expect(second.value.json()).resolves.toEqual({
      message: 'Your plan has reached its storage limit.',
    });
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
