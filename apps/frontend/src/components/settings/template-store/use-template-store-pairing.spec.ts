import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useTemplateStorePairing } from './use-template-store-pairing';

const fetchMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

const MESSAGE_TYPE = 'postmill:template-store-pairing';
const PAIRING_URL = 'https://templates.postmill.ai/pair?state=abc';
const PAIRING_PAYLOAD = {
  paired: true,
  accountName: 'Acme Store',
  returnTo: '/settings/templates',
  storeOrigin: 'https://templates.postmill.ai',
};

// jsdom's window.location is not writable; swap in a stub so the full-page
// fallback navigation can be asserted.
const location = { origin: 'https://app.example.com', assign: vi.fn() };
const originalLocation = window.location;

const dispatchPairingMessage = (data: Record<string, unknown>, origin = location.origin) => {
  window.dispatchEvent(new MessageEvent('message', { origin, data: { type: MESSAGE_TYPE, ...data } }));
};

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ url: PAIRING_URL }) });
  location.assign.mockReset();
  Object.defineProperty(window, 'location', { value: location, writable: true, configurable: true });
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'location', { value: originalLocation, writable: true, configurable: true });
});

describe('useTemplateStorePairing', () => {
  it('falls back to a full-page redirect when the popup is blocked, without entering the waiting state', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const { result } = renderHook(() => useTemplateStorePairing());

    await act(() => result.current.start());

    expect(fetchMock).toHaveBeenCalledWith('/template-store/pairing/start', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ returnTo: '/settings/templates' }),
    }));
    expect(location.assign).toHaveBeenCalledWith(PAIRING_URL);
    expect(result.current.waiting).toBe(false);
    expect(result.current.error).toBe('');
    expect(result.current.result).toBeNull();

    // Nothing was left running: advancing past the 10-minute timeout and a
    // late pairing signal must not flip any state.
    act(() => {
      vi.advanceTimersByTime(11 * 60 * 1000);
      dispatchPairingMessage(PAIRING_PAYLOAD);
    });
    expect(result.current.waiting).toBe(false);
    expect(result.current.error).toBe('');
    expect(result.current.result).toBeNull();
  });

  it('cancel after a real popup leaves the waiting state and tears down listeners and the poll', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue({ closed: false } as Window);
    const { result } = renderHook(() => useTemplateStorePairing());

    await act(() => result.current.start());

    expect(open).toHaveBeenCalledWith(PAIRING_URL, 'postmill-template-store', 'width=640,height=760,popup');
    expect(result.current.waiting).toBe(true);

    act(() => result.current.cancel());

    expect(result.current.waiting).toBe(false);
    expect(result.current.error).toBe('');
    expect(location.assign).not.toHaveBeenCalled();

    // A late signal from the abandoned popup must not set a result, and the
    // timeout must not surface a cancelled error.
    act(() => {
      dispatchPairingMessage(PAIRING_PAYLOAD);
      vi.advanceTimersByTime(11 * 60 * 1000);
    });
    expect(result.current.waiting).toBe(false);
    expect(result.current.error).toBe('');
    expect(result.current.result).toBeNull();
  });

  it('completes pairing through the popup message and leaves the waiting state', async () => {
    vi.spyOn(window, 'open').mockReturnValue({ closed: false } as Window);
    const { result } = renderHook(() => useTemplateStorePairing());

    await act(() => result.current.start());
    expect(result.current.waiting).toBe(true);

    // A message from another origin is ignored while waiting.
    act(() => {
      dispatchPairingMessage(PAIRING_PAYLOAD, 'https://evil.example.com');
    });
    expect(result.current.waiting).toBe(true);
    expect(result.current.result).toBeNull();

    act(() => {
      dispatchPairingMessage(PAIRING_PAYLOAD);
    });

    expect(result.current.waiting).toBe(false);
    expect(result.current.error).toBe('');
    expect(result.current.result).toMatchObject(PAIRING_PAYLOAD);
    expect(location.assign).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('postmill:template-store-pairing')).toBeNull();
  });
});
