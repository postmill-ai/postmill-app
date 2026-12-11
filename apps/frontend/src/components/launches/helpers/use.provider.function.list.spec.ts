import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function')
      >();
    return {
      ...actual,
      useCustomProviderFunction: () => ({ get: mocks.get }),
    };
  },
);

const translate = (_key: string, fallback: string) => fallback || _key;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => translate,
}));

import { IntegrationFunctionError } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { useProviderFunctionList } from './use.provider.function.list';

describe('useProviderFunctionList', () => {
  beforeEach(() => {
    mocks.get.mockReset();
  });

  it('keeps the items and exposes a retryable error when the load fails', async () => {
    mocks.get.mockRejectedValue(
      new IntegrationFunctionError('Slack channels failed: missing_scope', {
        reason: 'provider',
        retryable: true,
      }),
    );

    const { result } = renderHook(() => useProviderFunctionList('channels'));

    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.error?.message).toBe(
      'Slack channels failed: missing_scope',
    );
    expect(result.current.error?.retryable).toBe(true);
    expect(result.current.items).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  it('wraps an untyped failure in a generic retryable error', async () => {
    mocks.get.mockRejectedValue(new Error('network down'));

    const { result } = renderHook(() => useProviderFunctionList('boards'));

    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.error?.message).toBe(
      'Could not load the options. Please try again.',
    );
    expect(result.current.error?.reason).toBe('unknown');
  });

  it('recovers the list when retried after a failure', async () => {
    mocks.get
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce([{ id: 'C1', name: 'general' }]);

    const { result } = renderHook(() => useProviderFunctionList('channels'));

    await waitFor(() => expect(result.current.error).not.toBeNull());

    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.items).toEqual([{ id: 'C1', name: 'general' }]);
  });

  it('does not call the provider while disabled', () => {
    const { result } = renderHook(() =>
      useProviderFunctionList('label', { enabled: false }),
    );

    expect(mocks.get).not.toHaveBeenCalled();
    expect(result.current.items).toEqual([]);
    expect(result.current.loading).toBe(false);
  });
});
