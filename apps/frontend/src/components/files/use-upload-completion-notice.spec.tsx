import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const mockFetch = vi.fn();
const mockMutate = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('swr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('swr')>()),
  useSWRConfig: () => ({ mutate: mockMutate }),
}));

import { useUploadCompletionNotice } from './use-upload-completion-notice';

beforeEach(() => {
  mockFetch.mockReset();
  mockMutate.mockReset();
  mockFetch.mockResolvedValue({ ok: true });
});

describe('useUploadCompletionNotice', () => {
  it('groups saved rows by destination folder in one request', async () => {
    const { result } = renderHook(() => useUploadCompletionNotice());

    await act(async () => {
      await result.current([
        { id: 'f1', folderId: 'folder-a' },
        { id: 'f2', folderId: 'folder-a' },
        { id: 'f3', folderId: 'folder-b' },
        { id: 'f4', folderId: null },
      ]);
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('/notifications/upload-complete');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      destinations: [
        { folderId: 'folder-a', fileCount: 2 },
        { folderId: 'folder-b', fileCount: 1 },
        { folderId: null, fileCount: 1 },
      ],
    });
    expect(mockMutate).toHaveBeenCalledWith('notifications-count');
    expect(mockMutate).toHaveBeenCalledWith('notifications-list');
  });

  it('ignores refused save-media envelopes with no file id', async () => {
    const { result } = renderHook(() => useUploadCompletionNotice());

    await act(async () => {
      await result.current([
        { id: undefined, folderId: 'folder-a' },
        { id: '', folderId: 'folder-a' },
        { statusCode: 402, message: 'Payment required' },
      ]);
    });

    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('does not throw or refresh the bell when the notice endpoint refuses', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    const { result } = renderHook(() => useUploadCompletionNotice());

    await act(async () => {
      await expect(
        result.current([{ id: 'f1', folderId: 'folder-a' }])
      ).resolves.toBeUndefined();
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('swallows a network failure so a saved upload is not reported as failed', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useUploadCompletionNotice());

    await act(async () => {
      await expect(
        result.current([{ id: 'f1', folderId: 'folder-a' }])
      ).resolves.toBeUndefined();
    });

    expect(mockMutate).not.toHaveBeenCalled();
  });
});
