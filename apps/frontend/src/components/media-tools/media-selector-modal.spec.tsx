import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const { mockUppy, mockUploaderProps, mockDashboardProps, mockLanguage } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const uppy = {
    files: [] as any[],
    listeners,
    emit: () => listeners.forEach((listener) => listener()),
    addFile: vi.fn((file: File) => {
      const id = `uppy-${file.name}`;
      uppy.files = [
        ...uppy.files,
        {
          id,
          name: file.name,
          size: file.size,
          progress: { percentage: 0 },
          error: null,
          data: file,
        },
      ];
      uppy.emit();
      return id;
    }),
    removeFile: vi.fn((id: string) => {
      uppy.files = uppy.files.filter((file) => file.id !== id);
      uppy.emit();
    }),
    retryUpload: vi.fn((id: string) => {
      uppy.files = uppy.files.map((file) =>
        file.id === id ? { ...file, error: null } : file
      );
      uppy.emit();
      return Promise.resolve();
    }),
    reset: () => {
      uppy.files = [];
      uppy.addFile.mockClear();
      uppy.removeFile.mockClear();
      uppy.retryUpload.mockClear();
      uppy.emit();
    },
  };
  return {
    mockUppy: uppy,
    mockUploaderProps: { current: null as any },
    mockDashboardProps: { current: null as any },
    mockLanguage: { current: 'en' },
  };
});

vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (props: any) => {
    mockUploaderProps.current = props;
    return mockUppy;
  },
}));

vi.mock('@uppy/react', () => ({
  Dashboard: (props: any) => {
    mockDashboardProps.current = props;
    const files = React.useSyncExternalStore(
      (listener) => {
        mockUppy.listeners.add(listener);
        return () => mockUppy.listeners.delete(listener);
      },
      () => mockUppy.files
    );
    return (
      <div aria-label="Upload media">
        <input
          aria-label="Choose files"
          type="file"
          multiple
          onChange={(event) => {
            for (const file of Array.from(event.target.files || [])) mockUppy.addFile(file);
          }}
        />
        {files.map((file) => (
          <div key={file.id}>
            <span>{file.name}</span>
            <span>{Math.round(file.size / (1024 * 1024))} MB</span>
            <progress aria-label={`Progress ${file.name}`} max={100} value={file.progress.percentage} />
            <button aria-label={`Cancel upload ${file.name}`} onClick={() => mockUppy.removeFile(file.id)} />
            {file.error && (
              <>
                <span role="alert">{file.error}</span>
                <button aria-label={`Retry upload ${file.name}`} onClick={() => mockUppy.retryUpload(file.id)} />
              </>
            )}
          </div>
        ))}
      </div>
    );
  },
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), fallback)
      : fallback,
  useTranslationSettings: () => ({ resolvedLanguage: mockLanguage.current }),
}));

const mockToast = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));

const mockFetch = vi.fn();
let mockMediaCreateAllowed = true;
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => mockMediaCreateAllowed,
  }),
}));

// The stock tabs and the file browser each pull in large trees; this spec is
// about the picker's chrome and selection contract, so stand them in.
vi.mock('./stock-photos', () => ({
  StockPhotos: ({ onSelectFull, onDragStart, canImport }: any) => {
    const item = {
      url: 'https://stock.example/p.jpg',
      width: 10,
      height: 10,
      type: 'image',
      name: 'Stock Photo',
      source: 'unsplash',
    };
    if (canImport === false) {
      return <div data-testid="stock-browse-only">browse stock</div>;
    }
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
  FileManager: ({ onSelect, onFileDragStart, onFolderChange, refreshKey, folderRequest, onFoldersLoaded }: any) => {
    const file = { id: 'file-1', path: '/uploads/a.png', name: 'a.png', type: 'image/png' };
    React.useEffect(() => {
      onFoldersLoaded?.([
        {
          id: 'd1',
          name: 'Brand assets',
          color: null,
          parentId: null,
          children: [
            {
              id: 'd1a',
              name: 'Logos',
              color: null,
              parentId: 'd1',
              children: [],
              _count: { files: 0, children: 0 },
            },
          ],
          _count: { files: 0, children: 1 },
        },
      ]);
    }, [onFoldersLoaded]);
    return (
      <div>
        <span data-testid="my-files-refresh-key">{refreshKey}</span>
        <span data-testid="folder-request">
          {folderRequest ? `${folderRequest.folderId}:${folderRequest.nonce}` : ''}
        </span>
        <button
          data-testid="choose-folder"
          onClick={() =>
            onFolderChange('folder-1', 'Brand assets / Logos', '/files/Brand%20assets/Logos')
          }
        />
        <button
          data-testid="choose-brand-folder"
          onClick={() =>
            onFolderChange('d1', 'Brand assets', '/files/Brand%20assets')
          }
        />
        <button
          data-testid="my-file"
          draggable={!!onFileDragStart}
          onClick={() => onSelect([file])}
          onDragStart={(event) => onFileDragStart?.(file, event)}
        >
          pick file
        </button>
      </div>
    );
  },
}));

import { MediaSelectorModal } from './media-selector-modal';
import { useMediaPicker } from './use-media-picker';

const noop = () => {};

beforeEach(() => {
  mockToast.mockClear();
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      maxBytes: 1024 ** 3,
      image: { maxBytes: 10 * 1024 ** 2 },
      video: { maxBytes: 1024 ** 3 },
      audio: { maxBytes: 50 * 1024 ** 2 },
      document: { maxBytes: 50 * 1024 ** 2 },
    }),
  });
  mockUploaderProps.current = null;
  mockDashboardProps.current = null;
  mockLanguage.current = 'en';
  mockMediaCreateAllowed = true;
  mockUppy.reset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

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

  it('loads Uppy-owned strings for the active language and keeps custom overrides', () => {
    mockLanguage.current = 'fr-FR';
    render(<MediaSelectorModal open onClose={noop} />);

    const locale = mockDashboardProps.current.locale;
    expect(locale.strings.done).toBe('Terminé');
    expect(locale.strings.uploading).toBe('Téléversement en cours');
    expect(locale.strings.filesUploadedOfTotal[0]).toContain('fichier');
    expect(locale.pluralize(2)).toBe(1);
    expect(locale.strings.dashboardTitle).toBe('Upload media');
    expect(locale.strings.dropPasteFiles).toBe('Drop files here or %{browseFiles}');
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

  it('supports arrow-key navigation between media source tabs', () => {
    render(
      <MediaSelectorModal open onClose={noop} tabs={['My Files', 'Stock Photos']} />
    );
    const myFiles = screen.getByRole('tab', { name: 'My Files' });
    const photos = screen.getByRole('tab', { name: 'Stock Photos' });

    expect(myFiles.tabIndex).toBe(0);
    expect(photos.tabIndex).toBe(-1);

    fireEvent.keyDown(myFiles, { key: 'ArrowRight' });

    expect(photos.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(photos);
    expect(photos.tabIndex).toBe(0);
    expect(myFiles.tabIndex).toBe(-1);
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

describe('MediaSelectorModal stock import permissions', () => {
  it('hides stock import actions without media:create while preserving existing-file selection', async () => {
    mockMediaCreateAllowed = false;
    const onSelect = vi.fn();
    render(
      <MediaSelectorModal
        open
        onClose={noop}
        onSelect={onSelect}
        tabs={['My Files', 'Stock Photos']}
      />
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));
    expect(screen.queryByTestId('stock-photo')).toBeNull();
    expect(screen.getByTestId('stock-browse-only')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'My Files' }));
    fireEvent.click(screen.getByTestId('my-file'));

    await waitFor(() => expect(onSelect).toHaveBeenCalled());
    expect(onSelect.mock.calls[0][0]).toMatchObject({ source: 'file', fileId: 'file-1' });
  });

  it('keeps stock import actions with media:create', () => {
    render(
      <MediaSelectorModal open onClose={noop} tabs={['My Files', 'Stock Photos']} />
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));
    expect(screen.getByTestId('stock-photo')).toBeTruthy();
  });
});

describe('MediaSelectorModal uploads', () => {
  const uploadFile = (name: string, type = 'video/mp4', size = 1024) => {
    const file = new File(['content'], name, { type });
    Object.defineProperty(file, 'size', { value: size });
    fireEvent.change(screen.getByLabelText('Choose files'), { target: { files: [file] } });
    return `uppy-${name}`;
  };

  const savedFile = (id: string, name: string, type = 'image') => ({
    id,
    name,
    originalName: name,
    path: `/uploads/${name}`,
    thumbnail: null as null,
    alt: null as null,
    thumbnailTimestamp: null as null,
    fileSize: 1000,
    type,
    tags: null as null,
    description: null as null,
    folderId: null as null,
    createdAt: '2026-12-05T00:00:00.000Z',
  });

  it('hides upload without media:create while preserving existing-file selection', async () => {
    mockMediaCreateAllowed = false;
    const onSelect = vi.fn();
    render(<MediaSelectorModal open onClose={noop} onSelect={onSelect} />);

    expect(screen.queryByLabelText('Choose files')).toBeNull();
    fireEvent.click(screen.getByTestId('my-file'));
    await waitFor(() => expect(onSelect).toHaveBeenCalled());
  });

  it('shows file name, size and moving progress, and cancels that file', () => {
    render(<MediaSelectorModal open onClose={noop} />);
    const id = uploadFile('large.mp4', 'video/mp4', 200 * 1024 ** 2);

    expect(screen.getByText('large.mp4')).toBeTruthy();
    expect(screen.getByText('200 MB')).toBeTruthy();
    expect(mockUploaderProps.current.validateBeforeAdd).toBe(true);
    expect(mockUploaderProps.current.preserveFilesOnError).toBe(true);

    act(() => {
      mockUppy.files = mockUppy.files.map((file) =>
        file.id === id ? { ...file, progress: { percentage: 45 } } : file
      );
      mockUppy.emit();
    });
    expect(screen.getByRole('progressbar', { name: 'Progress large.mp4' }).getAttribute('value')).toBe('45');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload large.mp4' }));
    expect(mockUppy.removeFile).toHaveBeenCalledWith(id);
    expect(screen.queryByText('large.mp4')).toBeNull();
  });

  it('refreshes and announces each success when another file fails, then retries only the failure', () => {
    render(<MediaSelectorModal open onClose={noop} />);
    const firstId = uploadFile('first.png', 'image/png');
    const failedId = uploadFile('middle.mp4');
    const thirdId = uploadFile('third.png', 'image/png');

    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(savedFile('saved-1', 'first.png'), { id: firstId });
      mockUploaderProps.current.onFileUploadSuccess(savedFile('saved-3', 'third.png'), { id: thirdId });
      mockUppy.files = mockUppy.files.map((file) =>
        file.id === failedId ? { ...file, error: 'Storage is full' } : file
      );
      mockUppy.emit();
      mockUploaderProps.current.onFileUploadError({ id: failedId }, 'Storage is full');
    });

    expect(screen.getByTestId('my-files-refresh-key').textContent).toBe('2');
    expect(mockToast).toHaveBeenCalledWith('Uploaded first.png.', 'success');
    expect(mockToast).toHaveBeenCalledWith('Uploaded third.png.', 'success');
    expect(screen.getByRole('alert').textContent).toBe('Storage is full');
    expect(screen.queryByText(/message.*Storage/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry upload middle.mp4' }));
    expect(mockUppy.retryUpload).toHaveBeenCalledWith(failedId);
    expect(mockUppy.retryUpload).toHaveBeenCalledTimes(1);

    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(savedFile('saved-2', 'middle.mp4', 'video'), { id: failedId });
    });
    expect(screen.getByTestId('my-files-refresh-key').textContent).toBe('3');
    expect(mockToast).toHaveBeenCalledWith('Uploaded middle.mp4.', 'success');
  });

  it('handles a successful upload whose response has no type', () => {
    render(<MediaSelectorModal open onClose={noop} />);
    const typeless = { ...savedFile('saved-image', 'image.png'), type: undefined } as any;

    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(typeless, {});
    });

    expect(mockToast).toHaveBeenCalledWith('Uploaded image.png.', 'success');
    expect(screen.getByTestId('my-files-refresh-key').textContent).toBe('1');
    expect(screen.queryByText('Processing video…')).toBeNull();
  });

  it('keeps the selected folder in the shared uploader', () => {
    render(<MediaSelectorModal open onClose={noop} />);
    expect(mockUploaderProps.current.folderId).toBeNull();
    expect(mockUploaderProps.current.folderName).toBeNull();
    expect(mockUploaderProps.current.folderHref).toBe('/files');
    expect(mockUploaderProps.current.cancelOnUnmount).toBe(false);
    fireEvent.click(screen.getByTestId('choose-folder'));
    expect(mockUploaderProps.current.folderId).toBe('folder-1');
  });

  it('shows processing immediately and replaces it after the asynchronous thumbnail arrives', async () => {
    let thumbnail: string | null = null;
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ results: [{ ...savedFile('video-1', 'movie.mp4', 'video'), thumbnail }] }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    render(<MediaSelectorModal open onClose={noop} />);

    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(savedFile('video-1', 'movie.mp4', 'video'), {});
    });
    expect(screen.getByText('Processing video…')).toBeTruthy();
    expect(screen.getByTestId('my-files-refresh-key').textContent).toBe('1');
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=video-1'));

    thumbnail = '/thumbnails/movie.jpg';
    await waitFor(() => expect(screen.queryByText('Processing video…')).toBeNull(), { timeout: 5000 });
    expect(screen.getByTestId('my-files-refresh-key').textContent).toBe('2');
  });

  it('stops thumbnail polling when the picker closes', async () => {
    vi.useFakeTimers();
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ results: [savedFile('video-1', 'movie.mp4', 'video')] }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    const { rerender } = render(<MediaSelectorModal open onClose={noop} />);
    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(savedFile('video-1', 'movie.mp4', 'video'), {});
    });
    await act(async () => { await Promise.resolve(); });
    const calls = mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/files/by-ids')).length;

    rerender(<MediaSelectorModal open={false} onClose={noop} />);
    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/files/by-ids')).length).toBe(calls);
  });

  it('expires processing feedback after a bounded number of thumbnail polls', async () => {
    vi.useFakeTimers();
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ results: [savedFile('video-1', 'movie.mp4', 'video')] }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    render(<MediaSelectorModal open onClose={noop} />);
    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(savedFile('video-1', 'movie.mp4', 'video'), {});
    });
    await act(async () => { await Promise.resolve(); });

    for (let attempt = 1; attempt < 15; attempt += 1) {
      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
      });
    }

    expect(mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/files/by-ids'))).toHaveLength(15);
    expect(screen.queryByText('Processing video…')).toBeNull();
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

describe('MediaSelectorModal upload completion', () => {
  it('persists a notification naming the destination folder when an upload batch finishes', async () => {
    render(<MediaSelectorModal open onClose={noop} />);
    expect(mockUploaderProps.current.hostReportsUploadComplete).toBe(true);

    await act(async () => {
      await mockUploaderProps.current.onUploadSuccess([
        { id: 'file-1', folderId: 'folder-1' },
        { id: 'file-2', folderId: 'folder-1' },
      ]);
    });

    const call = mockFetch.mock.calls.find(
      ([url]) => url === '/notifications/upload-complete'
    );
    expect(call).toBeTruthy();
    expect(JSON.parse(call?.[1].body)).toEqual({
      destinations: [{ folderId: 'folder-1', fileCount: 2 }],
    });
  });

  it('persists a notice when a saved per-file retry completes', async () => {
    render(<MediaSelectorModal open onClose={noop} />);

    await act(async () => {
      // A single-file retry skips Uppy's `complete` event, so the uploader
      // forwards the saved row as a one-file completion instead.
      await mockUploaderProps.current.onUploadSuccess([
        { id: 'retried-1', folderId: 'folder-1' },
      ]);
    });

    const call = mockFetch.mock.calls.find(
      ([url]) => url === '/notifications/upload-complete'
    );
    expect(call).toBeTruthy();
    expect(JSON.parse(call?.[1].body)).toEqual({
      destinations: [{ folderId: 'folder-1', fileCount: 1 }],
    });
  });
});

describe('MediaSelectorModal upload destination receipt', () => {
  const savedRow = (id: string, name: string, folderId: string | null) => ({
    id,
    name,
    originalName: name,
    path: `/uploads/${name}`,
    thumbnail: null as null,
    alt: null as null,
    thumbnailTimestamp: null as null,
    fileSize: 1000,
    type: 'image',
    tags: null as null,
    description: null as null,
    folderId,
    createdAt: '2026-12-05T00:00:00.000Z',
  });

  // The picker reads the tree `FileManager` already fetched; the mocked manager
  // hands it over the same way the real one does.
  const renderPicker = (props: Record<string, unknown> = {}) =>
    render(<MediaSelectorModal open onClose={noop} {...props} />);

  it('keeps a durable receipt naming the folder a completed upload went to', async () => {
    renderPicker();
    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(
        savedRow('saved-1', 'first.png', 'd1'),
        {}
      );
    });

    const receipt = await screen.findByText('Files uploaded to "Brand assets"');
    // The filename toast still fires, but it is not where the folder is named.
    expect(mockToast).toHaveBeenCalledWith('Uploaded first.png.', 'success');

    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));

    // Not a toast: switching tabs does not erase where the upload went.
    expect(screen.getByText('Files uploaded to "Brand assets"')).toBe(receipt);
    expect(screen.getByRole('button', { name: 'Open folder' })).toBeTruthy();
  });

  const PickerHost = () => {
    const picker = useMediaPicker({ title: 'Pick media' });
    return (
      <>
        <button type="button" onClick={picker.open}>
          Open picker
        </button>
        {picker.element}
      </>
    );
  };

  it('records the durable notice and receipt when a late batch settles after the picker closes', async () => {
    render(<PickerHost />);
    fireEvent.click(screen.getByRole('button', { name: 'Open picker' }));
    const lateSavedMedia = mockUploaderProps.current.onLateSavedMedia;

    fireEvent.click(screen.getByRole('button', { name: 'Close media selector' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => {
      lateSavedMedia([savedRow('saved-1', 'first.png', 'd1')]);
    });

    await waitFor(() =>
      expect(
        mockFetch.mock.calls.some(
          ([url]) => url === '/notifications/upload-complete'
        )
      ).toBe(true)
    );
    const call = mockFetch.mock.calls.find(
      ([url]) => url === '/notifications/upload-complete'
    );
    expect(call?.[1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse(call?.[1].body)).toEqual({
      destinations: [{ folderId: 'd1', fileCount: 1 }],
    });
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open picker' }));
    expect(
      await screen.findByText('Files uploaded to "Brand assets"')
    ).toBeTruthy();
  });

  it('keeps a late receipt for the root folder on reopen', async () => {
    render(<PickerHost />);
    fireEvent.click(screen.getByRole('button', { name: 'Open picker' }));
    const lateSavedMedia = mockUploaderProps.current.onLateSavedMedia;

    fireEvent.click(screen.getByRole('button', { name: 'Close media selector' }));
    act(() => {
      lateSavedMedia([savedRow('saved-1', 'first.png', null)]);
    });

    await waitFor(() =>
      expect(
        mockFetch.mock.calls.some(
          ([url]) => url === '/notifications/upload-complete'
        )
      ).toBe(true)
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open picker' }));
    expect(
      await screen.findByText('Files uploaded to "All files"')
    ).toBeTruthy();
  });

  it('keeps a dismissed late receipt cleared on reopen', async () => {
    render(<PickerHost />);
    fireEvent.click(screen.getByRole('button', { name: 'Open picker' }));
    const lateSavedMedia = mockUploaderProps.current.onLateSavedMedia;
    fireEvent.click(screen.getByRole('button', { name: 'Close media selector' }));

    act(() => {
      lateSavedMedia([savedRow('saved-1', 'first.png', 'd1')]);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open picker' }));
    await screen.findByText('Files uploaded to "Brand assets"');

    fireEvent.click(
      screen.getByRole('button', { name: 'Dismiss upload notice' })
    );
    expect(screen.queryByText(/^Files uploaded to/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Close media selector' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open picker' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText(/^Files uploaded to/)).toBeNull();
  });

  it('opens the destination in the embedded file manager', async () => {
    renderPicker();
    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(
        savedRow('saved-1', 'first.png', 'd1a'),
        {}
      );
    });
    expect(await screen.findByText('Files uploaded to "Brand assets / Logos"')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));

    // The picker cannot reach into the manager's state; it asks it to navigate.
    expect(screen.getByTestId('folder-request').textContent).toBe('d1a:1');
    expect(screen.queryByText(/^Files uploaded to/)).toBeNull();
  });

  it('keeps a receipt when a file lands in the folder My Files last showed, on another tab', async () => {
    renderPicker();
    fireEvent.click(screen.getByTestId('choose-brand-folder'));
    expect(mockUploaderProps.current.folderId).toBe('d1');

    // My Files is unmounted on a stock tab, so the row would not be on screen
    // on return (the manager starts at All files) — matching the last folder
    // is not enough to suppress the receipt.
    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));
    expect(screen.queryByTestId('my-files-refresh-key')).toBeNull();

    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(
        savedRow('saved-1', 'first.png', 'd1'),
        {}
      );
    });

    expect(await screen.findByText('Files uploaded to "Brand assets"')).toBeTruthy();
  });

  it('brings My Files forward when Open folder is pressed on a stock tab', async () => {
    renderPicker();
    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(
        savedRow('saved-1', 'first.png', 'd1a'),
        {}
      );
    });
    await screen.findByText('Files uploaded to "Brand assets / Logos"');

    fireEvent.click(screen.getByRole('tab', { name: 'Stock Photos' }));
    expect(screen.getByRole('tab', { name: 'Stock Photos' }).getAttribute('aria-selected')).toBe(
      'true'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));

    // The embedded manager was unmounted on the stock tab: bring it back
    // before asking it to navigate, and keep the destination in the request.
    expect(screen.getByRole('tab', { name: 'My Files' }).getAttribute('aria-selected')).toBe(
      'true'
    );
    expect(screen.getByTestId('folder-request').textContent).toBe('d1a:1');
    expect(screen.queryByText(/^Files uploaded to/)).toBeNull();
  });

  it('names All files when the batch landed outside the open folder', async () => {
    renderPicker();
    fireEvent.click(screen.getByTestId('choose-folder'));
    expect(mockUploaderProps.current.folderId).toBe('folder-1');

    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(
        savedRow('saved-1', 'first.png', null),
        {}
      );
    });

    expect(await screen.findByText('Files uploaded to "All files"')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    expect(screen.getByTestId('folder-request').textContent).toBe('null:1');
  });

  it('does not announce a batch that is already in the folder on screen', async () => {
    renderPicker();
    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(
        savedRow('saved-1', 'first.png', null),
        {}
      );
    });

    expect(mockToast).toHaveBeenCalledWith('Uploaded first.png.', 'success');
    expect(screen.queryByText(/^Files uploaded to/)).toBeNull();
  });

  it('offers no destination link when the folder no longer resolves', async () => {
    renderPicker();
    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(
        savedRow('saved-1', 'first.png', 'deleted'),
        {}
      );
    });

    expect(
      await screen.findByText('Files uploaded to another folder')
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open folder' })).toBeNull();
  });

  it('drops the receipt once its destination is opened by hand', async () => {
    renderPicker();
    act(() => {
      mockUploaderProps.current.onFileUploadSuccess(
        savedRow('saved-1', 'first.png', 'd1'),
        {}
      );
    });
    await screen.findByText('Files uploaded to "Brand assets"');

    // The manager notifies the picker when the user opens a folder itself.
    fireEvent.click(screen.getByTestId('choose-brand-folder'));

    await waitFor(() => expect(screen.queryByText(/^Files uploaded to/)).toBeNull());
  });
});
