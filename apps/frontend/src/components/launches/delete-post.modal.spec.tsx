import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockFetch = vi.fn();
const mockShow = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, String(value)),
      fallback
    ),
}));
vi.mock('@postmill-ai/frontend/components/ui/loading-rows', () => ({
  LoadingRows: () => <div>Loading availability</div>,
}));

import { DeletePostModal } from './delete-post.modal';

const channel = (overrides: Record<string, any> = {}) => ({
  integrationId: 'integration-1',
  providerIdentifier: 'x',
  providerVersion: 'v1',
  channelName: 'X account',
  releaseCount: 2,
  supported: true,
  ...overrides,
});

const preview = (overrides: Record<string, any> = {}) => ({
  group: 'group-1',
  canDelete: true,
  releaseCount: 2,
  channels: [channel()],
  ...overrides,
});

const response = (body: any, ok = true) => ({ ok, json: async () => body });

const renderModal = (overrides: Record<string, any> = {}) => {
  const props = {
    group: 'group-1',
    close: vi.fn(),
    onDeleted: vi.fn(),
    onRemoveLocal: vi.fn(),
    ...overrides,
  };
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <DeletePostModal {...props} />
    </SWRConfig>
  );
  return props;
};

describe('DeletePostModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('confirms supported remote deletion and reports success', async () => {
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('deletion-capabilities')
          ? response(preview())
          : response({ outcome: 'deleted', localDeleted: true, channels: [] })
      )
    );
    const props = renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete everywhere' }));

    await waitFor(() => expect(props.onDeleted).toHaveBeenCalled());
    expect(mockFetch).toHaveBeenCalledWith('/posts/group-1/remote', { method: 'DELETE' });
    expect(mockShow).toHaveBeenCalledWith('Post deleted from the platforms and Postmill', 'success');
  });

  it('explains unavailable channels and keeps Postmill-only removal distinct', async () => {
    mockFetch.mockResolvedValue(response(preview({
      canDelete: false,
      channels: [channel({
        supported: false,
        reasonCode: 'unsupported_provider',
        reason: 'Platform deletion is unavailable for this channel version',
      })],
    })));
    const props = renderModal();

    expect(await screen.findByText('Platform deletion is unavailable for this channel version')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete everywhere' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove from Postmill only' }));
    expect(props.onRemoveLocal).toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('explains legacy LinkedIn comments that cannot be deleted from here', async () => {
    mockFetch.mockResolvedValue(response(preview({
      canDelete: false,
      channels: [channel({
        providerIdentifier: 'linkedin',
        supported: false,
        reasonCode: 'legacy_comment_id',
        reason: "This LinkedIn comment was saved before v1.7.0 and can't be deleted on LinkedIn. Remove it directly on LinkedIn instead.",
      })],
    })));
    const props = renderModal();

    expect(
      await screen.findByText(
        "This LinkedIn comment was saved before v1.7.0 and can't be deleted on LinkedIn. Remove it directly on LinkedIn instead."
      )
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete everywhere' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove from Postmill only' }));
    expect(props.onRemoveLocal).toHaveBeenCalled();
  });

  it('keeps partial failures visible and retries them', async () => {
    const failedResult = {
      outcome: 'partial',
      localDeleted: false,
      channels: [channel({
        supported: true,
        status: 'failed',
        releases: [{ postId: 'post-1', status: 'failed', code: 'reconnect_required', message: 'Reconnect this channel, then retry deletion' }],
      })],
    };
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('deletion-capabilities')
          ? response(preview())
          : response(failedResult)
      )
    );
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete everywhere' }));
    expect(await screen.findByText('Reconnect this channel, then retry deletion')).toBeTruthy();
    expect(screen.getByText('Some platform deletions need attention')).toBeTruthy();
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('deletion-capabilities')
          ? response(preview())
          : response({ outcome: 'deleted', localDeleted: true, channels: [] })
      )
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed deletions' }));
    await waitFor(() => expect(mockShow).toHaveBeenCalled());
  });

  it('blocks duplicate submissions while a request is pending', async () => {
    let resolveDelete: (value: any) => void = () => undefined;
    mockFetch.mockImplementation((url: string) => {
      if (url.includes('deletion-capabilities')) return Promise.resolve(response(preview()));
      return new Promise((resolve) => { resolveDelete = resolve; });
    });
    renderModal();

    const button = await screen.findByRole('button', { name: 'Delete everywhere' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    resolveDelete!(response({ outcome: 'deleted', localDeleted: true, channels: [] }));
    await waitFor(() => expect(mockShow).toHaveBeenCalled());
  });

  it('shows a safe request error without closing', async () => {
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('deletion-capabilities')
          ? response(preview())
          : response({ message: 'upstream secret' }, false)
      )
    );
    const props = renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete everywhere' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'The deletion could not be started. Refresh the channel list and try again.'
    );
    expect(screen.queryByText('upstream secret')).toBeNull();
    expect(props.onDeleted).not.toHaveBeenCalled();
  });
});
