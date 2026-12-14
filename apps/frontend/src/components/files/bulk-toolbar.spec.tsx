import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockToast = vi.fn();
const mockPush = vi.fn();

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
import { BulkToolbar } from './bulk-toolbar';

const selectedFiles = [
  { id: 'file-1', path: '/uploads/one.png' },
  { id: 'file-2', path: '/uploads/two.png' },
] as any;

const foldersData = [
  { id: 'folder-1', name: 'Campaign assets', color: null, parentId: null, children: [], _count: { files: 0, children: 0 } },
];

const renderToolbar = () => {
  const onClearSelection = vi.fn();
  const onRefresh = vi.fn();
  render(
    <BulkToolbar
      selectedFiles={selectedFiles}
      onClearSelection={onClearSelection}
      onRefresh={onRefresh}
      foldersData={foldersData}
    />
  );
  return { onClearSelection, onRefresh };
};

beforeEach(() => {
  mockFetch.mockReset();
  mockToast.mockReset();
  mockPush.mockReset();
});

describe('BulkToolbar — refused bulk mutations', () => {
  it('keeps the selection and shows the refusal when bulk delete is rejected', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Your role cannot delete files' }),
    });
    const { onClearSelection, onRefresh } = renderToolbar();

    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Your role cannot delete files', 'warning')
    );
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalledWith(
      '{{count}} files deleted',
      'success'
    );
  });

  it('keeps the move dialog and selection open when the move is refused', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 402,
      json: async () => ({ message: 'Upgrade to move files' }),
    });
    const { onClearSelection, onRefresh } = renderToolbar();

    fireEvent.click(screen.getByText('Move to Folder'));
    fireEvent.click(screen.getByText('Move'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Upgrade to move files', 'warning')
    );
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    // Dialog still rendered, so the user can pick a destination and retry.
    expect(screen.getByText('Root (no folder)')).toBeTruthy();
  });

  it('does not duplicate the shared rate-limit notice when bulk delete is throttled', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    const { onClearSelection, onRefresh } = renderToolbar();

    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/files/bulk/delete', expect.anything())
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The shared request handler already showed the localized notice.
    expect(mockToast).not.toHaveBeenCalled();
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('does not duplicate the shared rate-limit notice when a bulk move is throttled', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    const { onClearSelection, onRefresh } = renderToolbar();

    fireEvent.click(screen.getByText('Move to Folder'));
    fireEvent.click(screen.getByText('Move'));

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/files/bulk/move', expect.anything())
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockToast).not.toHaveBeenCalled();
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(screen.getByText('Root (no folder)')).toBeTruthy();
  });

  it('clears the selection and reports success only after the server accepts the delete', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const { onClearSelection, onRefresh } = renderToolbar();

    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('{{count}} files deleted', 'success')
    );
    expect(onClearSelection).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(mockToast).not.toHaveBeenCalledWith(expect.anything(), 'warning');
  });
});
