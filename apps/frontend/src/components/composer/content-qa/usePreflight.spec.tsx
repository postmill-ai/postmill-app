import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

import { usePreflight } from './usePreflight';

const params = {
  type: 'schedule',
  posts: [{ integration: { id: 'int-1' }, value: [] }],
};

const response = (result: any, ok = true) => ({
  ok,
  json: vi.fn().mockResolvedValue(result),
});

const preflight = (platform: string) => ({
  passed: true,
  results: [
    {
      integrationId: 'int-1',
      identifier: 'instagram',
      name: 'Account',
      platform,
      valid: true,
      warnings: [],
      blocks: [],
      findings: [],
    },
  ],
  blocking: [],
});

describe('usePreflight', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('marks background requests to suppress the global payment dialog', async () => {
    fetchMock.mockResolvedValue(response(preflight('Instagram')));
    const { result } = renderHook(() => usePreflight());

    await act(async () => {
      await result.current.runPreflight(params, { background: true });
    });

    expect(fetchMock.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        method: 'POST',
        suppressPaymentDialog: true,
      }),
    );
    expect(result.current.data?.results[0].platform).toBe('Instagram');
  });

  it('does not add the quiet billing option to explicit submit checks', async () => {
    fetchMock.mockResolvedValue(response(preflight('Instagram')));
    const { result } = renderHook(() => usePreflight());

    await act(async () => {
      await result.current.runPreflight(params);
    });

    expect(fetchMock.mock.calls[0][1].suppressPaymentDialog).toBeUndefined();
  });

  it('ignores an older response that resolves after the latest request', async () => {
    let resolveFirst!: (value: any) => void;
    let resolveSecond!: (value: any) => void;
    fetchMock
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveFirst = resolve)),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveSecond = resolve)),
      );
    const { result } = renderHook(() => usePreflight());

    let first!: Promise<any>;
    act(() => {
      first = result.current.runPreflight(params, { background: true });
    });
    let second!: Promise<any>;
    act(() => {
      second = result.current.runPreflight(params, { background: true });
    });

    await act(async () => {
      resolveSecond(response(preflight('Latest')));
      await second;
    });
    await act(async () => {
      resolveFirst(response(preflight('Stale')));
      await first;
    });

    expect(result.current.data?.results[0].platform).toBe('Latest');
    expect(result.current.loading).toBe(false);
  });

  it('clears stale inline data after a quiet background failure', async () => {
    fetchMock
      .mockResolvedValueOnce(response(preflight('Instagram')))
      .mockResolvedValueOnce(response({}, false));
    const { result } = renderHook(() => usePreflight());

    await act(async () => {
      await result.current.runPreflight(params, { background: true });
    });
    expect(result.current.data).not.toBeNull();

    await act(async () => {
      await result.current.runPreflight(params, { background: true });
    });
    expect(result.current.data).toBeNull();
    expect(result.current.error).toBe('Preflight check failed');
  });
});
