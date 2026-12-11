import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { IntegrationFunctionError } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { useProviderFunctionAction } from './use.provider.function.action';

describe('useProviderFunctionAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the typed failure and recovers when the last lookup is retried', async () => {
    const error = new IntegrationFunctionError(
      'Reddit restrictions failed: missing_scope',
      { reason: 'provider', retryable: true },
    );
    const action = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(undefined);

    const { result } = renderHook(() => useProviderFunctionAction());

    await act(async () => {
      await result.current.run(action);
    });

    expect(result.current.error?.message).toBe(error.message);
    expect(result.current.error?.reconnect).toBe(false);
    expect(result.current.loading).toBe(false);

    act(() => {
      result.current.retry();
    });

    await waitFor(() => {
      expect(result.current.error).toBeNull();
      expect(result.current.loading).toBe(false);
    });
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('wraps an untyped failure in a generic retryable error', async () => {
    const { result } = renderHook(() => useProviderFunctionAction());

    await act(async () => {
      await result.current.run(() => Promise.reject(new Error('network down')));
    });

    expect(result.current.error?.message).toBe(
      'Could not load the options. Please try again.',
    );
    expect(result.current.error?.reason).toBe('unknown');
  });
});
