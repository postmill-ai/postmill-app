import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockToast = vi.fn();
const mockPush = vi.fn();

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce(
          (s, [k, v]) => s.replace(`{{${k}}}`, String(v)),
          fallback
        )
      : fallback,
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
  { id: 'folder-1', name: 'Campaign assets', color: null as null, parentId: null as null, children: [] as never[], _count: { files: 0, children: 0 } },
];

const renderToolbar = (
  initial: { selectedFiles?: typeof selectedFiles; folderId?: string | null } = {}
) => {
  const onClearSelection = vi.fn();
  const onSelectionChange = vi.fn();
  const onRefresh = vi.fn();
  const props = {
    selectedFiles: initial.selectedFiles ?? selectedFiles,
    folderId: initial.folderId ?? null,
    onClearSelection,
    onSelectionChange,
    onRefresh,
    foldersData,
  };
  const view = render(<BulkToolbar {...props} />);
  const rerenderToolbar = (
    next: { selectedFiles?: typeof selectedFiles; folderId?: string | null } = {}
  ) =>
    view.rerender(
      <BulkToolbar
        {...props}
        selectedFiles={next.selectedFiles ?? props.selectedFiles}
        folderId={next.folderId === undefined ? props.folderId : next.folderId}
      />
    );
  return { onClearSelection, onSelectionChange, onRefresh, rerender: rerenderToolbar };
};

const openMoveDialog = () => {
  fireEvent.click(screen.getByText('Move to Folder'));
  fireEvent.click(screen.getByText('Move'));
};

beforeEach(() => {
  mockFetch.mockReset();
  mockToast.mockReset();
  mockPush.mockReset();
});

afterEach(cleanup);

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
      expect(mockToast).toHaveBeenCalledWith('2 files deleted', 'success')
    );
    expect(onClearSelection).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(mockToast).not.toHaveBeenCalledWith(expect.anything(), 'warning');
  });
});

describe('BulkToolbar — bulk move result reporting', () => {
  it('reports the moved count and keeps the files that stayed behind selected', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ count: 1, failedIds: ['file-2'] }),
    });
    const { onClearSelection, onSelectionChange, onRefresh } = renderToolbar();

    openMoveDialog();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        '1 of 2 files moved; 1 stayed in place',
        'warning'
      )
    );
    expect(onSelectionChange).toHaveBeenCalledWith([selectedFiles[1]]);
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(mockToast).not.toHaveBeenCalledWith('2 files moved', 'success');
  });

  it('keeps the selection and dialog open when a 2xx body cannot be read', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON at position 0');
      },
    });
    const { onClearSelection, onSelectionChange, onRefresh } = renderToolbar();

    openMoveDialog();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Could not confirm the move result. Check the folder before retrying.',
        'warning'
      )
    );
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(mockToast).not.toHaveBeenCalledWith('2 files moved', 'success');
    // Dialog still rendered so the user can verify and retry.
    expect(screen.getByText('Root (no folder)')).toBeTruthy();
  });

  it('treats a 2xx body without a numeric count as an unknown outcome', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ moved: 2 }),
    });
    const { onClearSelection, onSelectionChange } = renderToolbar();

    openMoveDialog();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Could not confirm the move result. Check the folder before retrying.',
        'warning'
      )
    );
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onSelectionChange).not.toHaveBeenCalled();
  });

  it('clears the selection and uses the server count when every file moved', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ count: 2, failedIds: [] as never[] }),
    });
    const { onClearSelection, onSelectionChange, onRefresh } = renderToolbar();

    openMoveDialog();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('2 files moved', 'success')
    );
    expect(onClearSelection).toHaveBeenCalledTimes(1);
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog and selection open when the move is refused', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Your role cannot move files' }),
    });
    const { onClearSelection, onSelectionChange, onRefresh } = renderToolbar();

    openMoveDialog();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Your role cannot move files',
        'warning'
      )
    );
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    // Dialog still rendered, so the user can pick another destination.
    expect(screen.getByText('Root (no folder)')).toBeTruthy();
  });

  it('keeps every file selected when the server moved some but named no leftovers', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ count: 1 }),
    });
    const { onClearSelection, onSelectionChange, onRefresh } = renderToolbar();

    openMoveDialog();

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        '1 of 2 files moved; 1 stayed in place',
        'warning'
      )
    );
    expect(onSelectionChange).toHaveBeenCalledWith(selectedFiles);
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not re-select old-folder leftovers after the user opened another folder', async () => {
    let resolveMove: (value: any) => void = () => {};
    mockFetch.mockReturnValue(
      new Promise((resolve) => {
        resolveMove = resolve;
      })
    );
    const { onClearSelection, onSelectionChange, rerender } = renderToolbar();

    openMoveDialog();
    // The user dismisses the dialog and opens another folder while the move is
    // still in flight. The late result must not repopulate the new folder's
    // selection with files that stayed in the old one.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Close move dialog' }), {
      key: 'Escape',
    });
    rerender({ selectedFiles: [], folderId: 'folder-1' });

    resolveMove({ ok: true, json: async () => ({ count: 1, failedIds: ['file-2'] }) });

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        '1 of 2 files moved; 1 stayed in place',
        'warning'
      )
    );
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(onClearSelection).not.toHaveBeenCalled();
  });

  it('does not clear a new folder’s selection when a late full-move result arrives', async () => {
    let resolveMove: (value: any) => void = () => {};
    mockFetch.mockReturnValue(
      new Promise((resolve) => {
        resolveMove = resolve;
      })
    );
    const { onClearSelection, rerender } = renderToolbar();

    openMoveDialog();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Close move dialog' }), {
      key: 'Escape',
    });
    rerender({ selectedFiles: [], folderId: 'folder-1' });

    resolveMove({ ok: true, json: async () => ({ count: 2, failedIds: [] as never[] }) });

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('2 files moved', 'success')
    );
    expect(onClearSelection).not.toHaveBeenCalled();
  });
});
