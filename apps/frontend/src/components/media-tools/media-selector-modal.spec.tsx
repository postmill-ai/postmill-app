import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), fallback)
      : fallback,
}));

const mockToast = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

// The stock tabs and the file browser each pull in large trees; this spec is
// about the picker's chrome and selection contract, so stand them in.
vi.mock('./stock-photos', () => ({
  StockPhotos: ({ onSelectFull, onDragStart }: any) => {
    const item = {
      url: 'https://stock.example/p.jpg',
      width: 10,
      height: 10,
      type: 'image',
      name: 'Stock Photo',
      source: 'unsplash',
    };
    return (
      <button
        data-testid="stock-photo"
        draggable={!!onDragStart}
        onClick={() => onSelectFull(item)}
        onDragStart={(event) => onDragStart?.(item, event)}
      >
        pick stock
      </button>
    );
  },
}));
vi.mock('./stock-videos', () => ({ StockVideos: () => <div /> }));
vi.mock('./stock-vectors', () => ({ StockVectors: () => <div /> }));
vi.mock('./stock-stickers', () => ({ StockStickers: () => <div /> }));
vi.mock('./stock-icons', () => ({ StockIcons: () => <div /> }));
vi.mock('@postmill-ai/frontend/components/files/file-manager', () => ({
  FileManager: ({ onSelect, onFileDragStart }: any) => {
    const file = { id: 'file-1', path: '/uploads/a.png', name: 'a.png', type: 'image/png' };
    return (
      <button
        data-testid="my-file"
        draggable={!!onFileDragStart}
        onClick={() => onSelect([file])}
        onDragStart={(event) => onFileDragStart?.(file, event)}
      >
        pick file
      </button>
    );
  },
}));

import { MediaSelectorModal } from './media-selector-modal';

const noop = () => {};

beforeEach(() => {
  mockToast.mockClear();
  mockFetch.mockReset();
});
afterEach(cleanup);

describe('MediaSelectorModal chrome', () => {
  it('names itself, so the dialog is never anonymous', () => {
    render(<MediaSelectorModal open onClose={noop} />);

    const dialog = screen.getByRole('dialog');
    expect(screen.getByRole('heading', { name: 'Select media' })).toBeTruthy();
    // The accessible name comes from the visible title, not a hidden aria-label.
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)!.textContent).toBe('Select media');
    expect(dialog.getAttribute('aria-label')).toBeNull();
  });

  it('takes a contextual title from the caller', () => {
    render(<MediaSelectorModal open onClose={noop} title="Background image" />);
    expect(screen.getByRole('heading', { name: 'Background image' })).toBeTruthy();
  });

  it('is exactly one dialog — no nested chrome', () => {
    render(<MediaSelectorModal open onClose={noop} title="Add media" />);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('keeps the same panel size in single and multi-select mode', () => {
    const { unmount } = render(<MediaSelectorModal open onClose={noop} />);
    const single = screen.getByTestId('media-picker').className;
    unmount();

    render(<MediaSelectorModal open onClose={noop} multiple />);
    expect(screen.getByTestId('media-picker').className).toBe(single);
  });

  it('renders nothing when closed', () => {
    const { container } = render(<MediaSelectorModal open={false} onClose={noop} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('MediaSelectorModal tabs', () => {
  const tabNames = (slot?: 'inline' | 'desktop-only') =>
    [...document.querySelectorAll(`[data-overflow-slot${slot ? `="${slot}"` : ''}]`)]
      .map((tab) => tab.textContent);

  it('opens on your own files, not on stock', () => {
    render(<MediaSelectorModal open onClose={noop} />);

    expect(tabNames()[0]).toBe('My Files');
    expect(screen.getByRole('tab', { name: 'My Files' }).getAttribute('aria-selected')).toBe(
      'true'
    );
  });

  it('takes an explicit tab list verbatim, in order', () => {
    // `kinds` can't separate the image sub-sources — Photos, Vectors, Stickers
    // and Icons are all 'image' — so "My Files and stock photos, nothing else"
    // needs an allow-list.
    render(
      <MediaSelectorModal open onClose={noop} tabs={['My Files', 'Stock Photos']} />
    );
    expect(tabNames()).toEqual(['My Files', 'Stock Photos']);
  });

  it('lets the tab list beat kinds and excludeTabs', () => {
    render(
      <MediaSelectorModal
        open
        onClose={noop}
        tabs={['Stock Videos']}
        kinds={['image']}
        excludeTabs={['Stock Videos']}
      />
    );
    expect(tabNames()).toEqual(['Stock Videos']);
  });

  it('ignores a tab name it does not have', () => {
    render(
      <MediaSelectorModal
        open
        onClose={noop}
        tabs={['My Files', 'Stock Nonsense' as never]}
      />
    );
    expect(tabNames()).toEqual(['My Files']);
  });

  it('uses full stock tab labels without a floating section label', () => {
    const { container } = render(<MediaSelectorModal open onClose={noop} />);

    expect(tabNames('inline')).toEqual(['My Files', 'Stock Audio', 'Stock Icons']);
    expect(tabNames('desktop-only')).toEqual([
      'Stock Photos',
      'Stock Stickers',
      'Stock Vectors',
      'Stock Videos',
    ]);
    expect(screen.queryByText('Stock:')).toBeNull();
    expect(container.querySelector('[data-slot="tabs-section"]')).toBeNull();
  });

  it('still leads with My Files when kinds filters the stock tabs away', () => {
    render(<MediaSelectorModal open onClose={noop} kinds={['audio']} />);

    expect(tabNames()).toEqual(['My Files', 'Stock Audio']);
  });

  it('drops individual stock tabs via excludeTabs', () => {
    render(
      <MediaSelectorModal
        open
        onClose={noop}
        kinds={['image', 'video']}
        excludeTabs={['Stock Stickers', 'Stock Icons']}
      />
    );

    expect(tabNames()).not.toContain('Stock Stickers');
    expect(tabNames()).not.toContain('Stock Icons');
    expect(tabNames()).toContain('Stock Photos');
  });
});

describe('MediaSelectorModal selection', () => {
  it('uses a disabled generic action at zero and counts selected media', () => {
    render(<MediaSelectorModal open onClose={noop} multiple />);

    const emptyAction = screen.getByRole('button', { name: 'Add selected media' });
    expect(emptyAction).toHaveProperty('disabled', true);
    expect(screen.queryByText('Confirm (0)')).toBeNull();

    fireEvent.click(screen.getByTestId('my-file'));
    const action = screen.getByRole('button', { name: 'Add 1 selected media' });
    expect(action).toHaveProperty('disabled', false);
  });

  it('supports context-aware post wording at zero and two selections', () => {
    render(
      <MediaSelectorModal
        open
        onClose={noop}
        multiple
        getConfirmLabel={(count) => count === 0 ? 'Add to post' : `Add ${count} to post`}
      />
    );

    expect(screen.getByRole('button', { name: 'Add to post' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByTestId('my-file'));
    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));
    fireEvent.click(screen.getByTestId('stock-photo'));

    expect(screen.getByRole('button', { name: 'Add 2 to post' })).toHaveProperty('disabled', false);
    expect(screen.queryByText('Confirm (0)')).toBeNull();
  });

  it('hands back a file pick and closes', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<MediaSelectorModal open onClose={onClose} onSelect={onSelect} />);

    fireEvent.click(screen.getByTestId('my-file'));

    await waitFor(() => expect(onSelect).toHaveBeenCalled());
    expect(onSelect.mock.calls[0][0]).toMatchObject({
      source: 'file',
      fileId: 'file-1',
      url: '/uploads/a.png',
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('accumulates a batch in multi-select and confirms it', async () => {
    const onConfirm = vi.fn();
    render(<MediaSelectorModal open onClose={noop} multiple onConfirm={onConfirm} />);

    fireEvent.click(screen.getByTestId('my-file'));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 selected media' }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(onConfirm.mock.calls[0][0]).toHaveLength(1);
  });

  it('records only after the asynchronous action succeeds', async () => {
    let finish: (value: boolean) => void = () => {};
    const onSelect = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    render(<MediaSelectorModal open onClose={noop} onSelect={onSelect} />);

    fireEvent.click(screen.getByTestId('my-file'));
    await waitFor(() => expect(onSelect).toHaveBeenCalled());
    expect(mockFetch).not.toHaveBeenCalled();

    finish(true);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith(
      '/files/file-1/usage', expect.objectContaining({ method: 'POST' })
    ));
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).action).toBe('insert');
  });

  it('does not record a rejected action and supports replacement semantics', async () => {
    const rejected = vi.fn().mockResolvedValue(false);
    const { unmount } = render(<MediaSelectorModal open onClose={noop} onSelect={rejected} />);
    fireEvent.click(screen.getByTestId('my-file'));
    await waitFor(() => expect(rejected).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockFetch).not.toHaveBeenCalled();
    unmount();

    mockFetch.mockReset();
    render(<MediaSelectorModal open onClose={noop} onSelect={vi.fn()} usageAction="replace" />);
    fireEvent.click(screen.getByTestId('my-file'));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).action).toBe('replace');
  });

  it('records only the successful IDs returned by a partial batch', async () => {
    const onConfirm = vi.fn().mockResolvedValue(['successful-file']);
    render(<MediaSelectorModal open onClose={noop} multiple onConfirm={onConfirm} />);

    fireEvent.click(screen.getByTestId('my-file'));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 selected media' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockFetch.mock.calls[0][0]).toBe('/files/successful-file/usage');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('MediaSelectorModal outbound drags', () => {
  it('routes a File Library drag without selecting and restores the picker on cancel', async () => {
    const onMediaDragStart = vi.fn();
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(
      <MediaSelectorModal
        open
        onClose={onClose}
        onSelect={onSelect}
        onMediaDragStart={onMediaDragStart}
      />
    );

    fireEvent.dragStart(screen.getByTestId('my-file'), {
      dataTransfer: { effectAllowed: 'copy', dropEffect: 'none' },
    });
    const overlay = screen.getByTestId('media-picker').parentElement!;
    expect(onMediaDragStart).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'file', fileId: 'file-1', type: 'image' }),
      expect.anything()
    );
    expect(onSelect).not.toHaveBeenCalled();
    expect(overlay.className).not.toContain('pointer-events-none');
    await waitFor(() => expect(overlay.className).toContain('pointer-events-none'));
    expect(overlay.className).toContain('opacity-0');

    fireEvent.dragEnd(overlay, { dataTransfer: { dropEffect: 'none' } });
    expect(overlay.className).not.toContain('pointer-events-none');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('supports stock-photo drags and closes after an accepted copy drop', async () => {
    const onMediaDragStart = vi.fn();
    const onClose = vi.fn();
    render(
      <MediaSelectorModal
        open
        onClose={onClose}
        tabs={['My Files', 'Stock Photos']}
        onMediaDragStart={onMediaDragStart}
      />
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));
    fireEvent.dragStart(screen.getByTestId('stock-photo'), {
      dataTransfer: { effectAllowed: 'copy', dropEffect: 'none' },
    });
    expect(onMediaDragStart).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'stock', url: 'https://stock.example/p.jpg' }),
      expect.anything()
    );

    await waitFor(() => expect(screen.getByTestId('media-picker').parentElement!.className).toContain('pointer-events-none'));
    fireEvent.dragEnd(screen.getByTestId('media-picker').parentElement!, {
      dataTransfer: { dropEffect: 'copy' },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('never hides the picker after a drag ends before the deferred transition', async () => {
    render(<MediaSelectorModal open onClose={noop} onMediaDragStart={vi.fn()} />);
    fireEvent.dragStart(screen.getByTestId('my-file'), {
      dataTransfer: { effectAllowed: 'copy', dropEffect: 'none' },
    });
    const overlay = screen.getByTestId('media-picker').parentElement!;

    fireEvent.dragEnd(overlay, { dataTransfer: { dropEffect: 'none' } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(overlay.className).not.toContain('pointer-events-none');
    expect(overlay.className).not.toContain('opacity-0');
  });
});

describe('MediaSelectorModal requireFile', () => {
  it('imports a stock pick so the caller always gets a fileId', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'imported-1', path: '/uploads/imported.png' }),
    });
    const onSelect = vi.fn();
    render(
      <MediaSelectorModal open onClose={noop} onSelect={onSelect} requireFile importName="logo" />
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));
    fireEvent.click(screen.getByTestId('stock-photo'));

    await waitFor(() => expect(onSelect).toHaveBeenCalled());
    expect(mockFetch).toHaveBeenCalledWith('/files/import', expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).name).toBe('logo');
    expect(onSelect.mock.calls[0][0]).toMatchObject({
      source: 'file',
      fileId: 'imported-1',
      url: '/uploads/imported.png',
    });
  });

  it('does not import a pick that is already a file', async () => {
    const onSelect = vi.fn();
    render(<MediaSelectorModal open onClose={noop} onSelect={onSelect} requireFile />);

    fireEvent.click(screen.getByTestId('my-file'));

    await waitFor(() => expect(onSelect).toHaveBeenCalled());
    expect(mockFetch).not.toHaveBeenCalledWith('/files/import', expect.anything());
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith(
      '/files/file-1/usage',
      expect.objectContaining({ method: 'POST' })
    ));
  });

  it('keeps the dialog open and warns when the import fails', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 415, text: async () => 'nope' });
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<MediaSelectorModal open onClose={onClose} onSelect={onSelect} requireFile />);

    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));
    fireEvent.click(screen.getByTestId('stock-photo'));

    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    // Handing back a fileId-less item is what used to strand picks silently.
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
