import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  show: vi.fn(),
  push: vi.fn(),
  recovered: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

import { usePostRecovery } from './use.post.recovery';

describe('usePostRecovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('retries a failed post and refreshes calendar data', async () => {
    mocks.fetch.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => usePostRecovery(mocks.recovered));

    await result.current.retryPost('post-1');

    expect(mocks.fetch).toHaveBeenCalledWith('/posts/post-1/retry', { method: 'POST' });
    expect(mocks.show).toHaveBeenCalledWith('Post queued for retry', 'success');
    expect(mocks.recovered).toHaveBeenCalledTimes(1);
  });

  it('surfaces the retry API reason without refreshing', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'Post is not in an error state' }),
    });
    const { result } = renderHook(() => usePostRecovery(mocks.recovered));

    await result.current.retryPost('post-1');

    expect(mocks.show).toHaveBeenCalledWith('Post is not in an error state', 'warning');
    expect(mocks.recovered).not.toHaveBeenCalled();
  });

  it('starts OAuth reconnect for the existing channel and credential config', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/integrations/list') {
        return {
          ok: true,
          json: async () => ({ integrations: [{ id: 'channel-1', isCustomFields: false }] }),
        };
      }
      return {
        ok: true,
        json: async () => ({ url: 'https://provider.example/oauth' }),
      };
    });
    const { result } = renderHook(() => usePostRecovery());

    await result.current.reconnectChannel({
      id: 'channel-1',
      providerIdentifier: 'facebook',
      providerConfigId: 'config-1',
    });

    expect(mocks.fetch).toHaveBeenNthCalledWith(1, '/integrations/list');
    expect(mocks.fetch).toHaveBeenNthCalledWith(
      2,
      '/integrations/social/facebook?refresh=channel-1&config=config-1'
    );
    expect(open).toHaveBeenCalledWith('https://provider.example/oauth', '_self');
    open.mockRestore();
  });

  it('routes credential-based channels to channel settings', async () => {
    const { result } = renderHook(() => usePostRecovery());

    await result.current.reconnectChannel({
      id: 'channel-1',
      providerIdentifier: 'bluesky',
      customFields: [{ key: 'password' }],
    });

    expect(mocks.push).toHaveBeenCalledWith('/settings/channels');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('resolves credential-form metadata from the integration list when the post row lacks it', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        integrations: [
          {
            id: 'channel-1',
            customFields: [{ key: 'password' }],
            isCustomFields: true,
          },
        ],
      }),
    });
    const { result } = renderHook(() => usePostRecovery());

    expect(mocks.fetch).not.toHaveBeenCalled();

    await result.current.reconnectChannel({
      id: 'channel-1',
      providerIdentifier: 'bluesky',
    });

    expect(mocks.push).toHaveBeenCalledWith('/settings/channels');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith('/integrations/list');
  });

  it('clears pending state after a reconnect failure', async () => {
    mocks.fetch.mockResolvedValue({ ok: false, json: async () => ({ err: true }) });
    const { result } = renderHook(() => usePostRecovery());

    await result.current.reconnectChannel({ id: 'channel-1', providerIdentifier: 'x' });

    await waitFor(() => expect(result.current.reconnectingChannelId).toBeNull());
    expect(mocks.show).toHaveBeenCalledWith('Could not connect to the platform', 'warning');
  });
});
