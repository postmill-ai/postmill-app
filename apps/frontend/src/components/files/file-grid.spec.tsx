import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, any>) => {
    const escapeValue = params?.interpolation?.escapeValue !== false;
    return Object.entries(params || {})
      .filter(([key]) => key !== 'interpolation')
      .reduce(
        (s, [k, v]) =>
          s.replace(
            `{{${k}}}`,
            escapeValue
              ? String(v).replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;')
              : String(v)
          ),
        fallback
      );
  },
}));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (p: string) => p }),
}));
vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { resolvedLanguage: 'en' },
}));

// jsdom has no PointerEvent constructor; React's pointer handlers only need
// the MouseEvent shape (clientX/clientY/button), so alias them for tests.
if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  (window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = window.MouseEvent;
}

import { FileGrid } from './file-grid';
import type { FileItem } from './file-manager';
import type { FolderItem } from './folder.utils';

const file = (id: string, name: string): FileItem => ({
  id,
  name: `${id}.png`,
  originalName: name,
  path: `/uploads/${id}.png`,
  thumbnail: null,
  alt: null,
  thumbnailTimestamp: null,
  fileSize: 1024,
  type: 'image',
  tags: null,
  description: null,
  folderId: null,
  createdAt: '2026-07-01T00:00:00.000Z',
});

const folder = (id: string, name: string): FolderItem => ({
  id,
  name,
  color: null,
  parentId: null,
  children: [],
  _count: { files: 3, children: 0 },
});

const baseProps = {
  selectedFiles: [] as never[],
  onToggleSelect: vi.fn(),
  onFileClick: vi.fn(),
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('FileGrid', () => {
  it('renders folders before files', () => {
    render(
      <FileGrid
        {...baseProps}
        files={[file('f1', 'alpha.png')]}
        folders={[folder('d1', 'Brand assets')]}
        onFolderOpen={vi.fn()}
      />
    );

    const tiles = screen.getAllByRole('button');
    // Folder tile first, then the file tile.
    expect(tiles[0].getAttribute('aria-label')).toBe('Open folder Brand assets');
    expect(tiles[1].textContent).toContain('alpha.png');
  });

  it('does not HTML-escape user folder names in the open-folder label', () => {
    render(
      <FileGrid
        {...baseProps}
        files={[]}
        folders={[folder('d1', "Rick's Stuff")]}
        onFolderOpen={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: "Open folder Rick's Stuff" })).toBeTruthy();
  });

  it('labels the two sections only when both are present', () => {
    const { rerender } = render(
      <FileGrid
        {...baseProps}
        files={[file('f1', 'alpha.png')]}
        folders={[folder('d1', 'Brand')]}
        onFolderOpen={vi.fn()}
      />
    );
    expect(screen.getByText('Folders')).toBeTruthy();
    expect(screen.getByText('Files')).toBeTruthy();

    rerender(<FileGrid {...baseProps} files={[]} folders={[folder('d1', 'Brand')]} onFolderOpen={vi.fn()} />);
    expect(screen.queryByText('Folders')).toBeNull();
  });

  it('renders a folder-only directory (does not bail out when files are empty)', () => {
    render(
      <FileGrid {...baseProps} files={[]} folders={[folder('d1', 'Brand')]} onFolderOpen={vi.fn()} />
    );

    expect(screen.getByText('Brand')).toBeTruthy();
  });

  it('renders nothing when there are neither files nor folders', () => {
    const { container } = render(<FileGrid {...baseProps} files={[]} folders={[]} />);
    expect(container.innerHTML).toBe('');
  });

  it('opens the folder on click rather than selecting it — even in picker mode', () => {
    // Folders never enter the file selection model, so the picker's onSelect
    // must not fire for them.
    const onFolderOpen = vi.fn();
    const onSelect = vi.fn();
    render(
      <FileGrid
        {...baseProps}
        files={[]}
        folders={[folder('d1', 'Brand')]}
        onFolderOpen={onFolderOpen}
        onSelect={onSelect}
      />
    );

    fireEvent.click(screen.getByLabelText('Open folder Brand'));

    expect(onFolderOpen).toHaveBeenCalledWith('d1');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shows the folder item count', () => {
    render(
      <FileGrid {...baseProps} files={[]} folders={[folder('d1', 'Brand')]} onFolderOpen={vi.fn()} />
    );

    expect(screen.getByText('3 items')).toBeTruthy();
  });

  it('right-click on a file tile opens the file menu, not the folder menu', () => {
    const onFileMenu = vi.fn();
    const onFolderMenu = vi.fn();
    const target = file('f1', 'alpha.png');
    render(
      <FileGrid
        {...baseProps}
        files={[target]}
        folders={[folder('d1', 'Brand')]}
        onFolderOpen={vi.fn()}
        onFileMenu={onFileMenu}
        onFolderMenu={onFolderMenu}
      />
    );

    const fileTile = screen.getAllByRole('button')[1];
    fireEvent.contextMenu(fileTile, { clientX: 40, clientY: 50 });

    expect(onFileMenu).toHaveBeenCalledTimes(1);
    expect(onFileMenu.mock.calls[0][1]).toEqual(target);
    expect(onFolderMenu).not.toHaveBeenCalled();
  });

  it('right-click on a folder tile opens the folder menu', () => {
    const onFolderMenu = vi.fn();
    const target = folder('d1', 'Brand');
    render(
      <FileGrid
        {...baseProps}
        files={[]}
        folders={[target]}
        onFolderOpen={vi.fn()}
        onFolderMenu={onFolderMenu}
      />
    );

    fireEvent.contextMenu(screen.getByLabelText('Open folder Brand'), { clientX: 1, clientY: 2 });

    expect(onFolderMenu.mock.calls[0][1]).toEqual(target);
  });

  it('selects a file on click and previews on double-click when not picking', () => {
    const onToggleSelect = vi.fn();
    const onFileClick = vi.fn();
    const target = file('f1', 'alpha.png');
    render(
      <FileGrid
        {...baseProps}
        onToggleSelect={onToggleSelect}
        onFileClick={onFileClick}
        files={[target]}
        folders={[]}
      />
    );

    const tile = screen.getByRole('button');
    fireEvent.click(tile);
    expect(onToggleSelect).toHaveBeenCalledWith(target);

    fireEvent.doubleClick(tile);
    expect(onFileClick).toHaveBeenCalledWith(target);
  });

  it('arms drag only after the pointer travels past the threshold', () => {
    // An always-draggable tile turns a slightly sloppy click into a drag that
    // swallows the click. The tile must stay non-draggable until the press has
    // moved ~5px, and disarm again on release.
    const target = file('f1', 'alpha.png');
    render(<FileGrid {...baseProps} files={[target]} folders={[]} />);

    const tile = screen.getByRole('button');
    expect(tile.getAttribute('draggable')).toBe('false');

    fireEvent.pointerDown(tile, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(tile, { clientX: 102, clientY: 101 });
    expect(tile.getAttribute('draggable')).toBe('false');

    fireEvent.pointerMove(tile, { clientX: 110, clientY: 100 });
    expect(tile.getAttribute('draggable')).toBe('true');

    // Releasing without a drag disarms again, so the next click is clean.
    fireEvent.pointerUp(tile, { clientX: 110, clientY: 100 });
    expect(tile.getAttribute('draggable')).toBe('false');
  });

  it('still fires the click after a small sub-threshold wiggle', () => {
    const onToggleSelect = vi.fn();
    const target = file('f1', 'alpha.png');
    render(
      <FileGrid {...baseProps} onToggleSelect={onToggleSelect} files={[target]} folders={[]} />
    );

    const tile = screen.getByRole('button');
    fireEvent.pointerDown(tile, { button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerMove(tile, { clientX: 53, clientY: 52 });
    fireEvent.pointerUp(tile, { clientX: 53, clientY: 52 });
    fireEvent.click(tile);

    expect(onToggleSelect).toHaveBeenCalledWith(target);
  });

  it('suppresses the synthetic click some browsers fire on the drag source after drop', () => {
    const onToggleSelect = vi.fn();
    const target = file('f1', 'alpha.png');
    render(
      <FileGrid {...baseProps} onToggleSelect={onToggleSelect} files={[target]} folders={[]} />
    );

    const tile = screen.getByRole('button');
    fireEvent.pointerDown(tile, { button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerMove(tile, { clientX: 80, clientY: 80 });
    fireEvent.dragStart(tile, { dataTransfer: { setData: vi.fn(), effectAllowed: '' } });
    fireEvent.dragEnd(tile);
    fireEvent.click(tile);

    expect(onToggleSelect).not.toHaveBeenCalled();
    expect(tile.getAttribute('draggable')).toBe('false');

    // …but the NEXT genuine click must not be eaten.
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60 });
    fireEvent.pointerUp(tile, { clientX: 60, clientY: 60 });
    fireEvent.click(tile);
    expect(onToggleSelect).toHaveBeenCalledWith(target);
  });

  it('emits the full file as a copy drag in picker mode', () => {
    const onFileDragStart = vi.fn();
    const target = file('f1', 'alpha.png');
    render(
      <FileGrid
        {...baseProps}
        files={[target]}
        folders={[]}
        onFileDragStart={onFileDragStart}
      />
    );
    const tile = screen.getByRole('button');
    expect(tile.getAttribute('draggable')).toBe('false');
    fireEvent.pointerDown(tile, { button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerMove(tile, { clientX: 80, clientY: 80 });
    const dataTransfer = { setData: vi.fn(), effectAllowed: 'move' };

    fireEvent.dragStart(tile, { dataTransfer });

    expect(dataTransfer.effectAllowed).toBe('copyMove');
    expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'f1');
    expect(onFileDragStart).toHaveBeenCalledWith(target, expect.anything());
  });

  it('renders the play overlay on video tiles but not on image tiles', () => {
    const video = {
      ...file('v1', 'clip.webm'),
      name: 'v1.webm',
      path: '/uploads/v1.webm',
      type: 'video',
    };
    render(<FileGrid {...baseProps} files={[video, file('f1', 'alpha.png')]} folders={[]} />);

    expect(screen.getAllByTestId('video-play-overlay')).toHaveLength(1);
  });

  it('treats a full video/* mime type as video too', () => {
    const video = {
      ...file('v1', 'clip.mov'),
      name: 'v1.mov',
      path: '/uploads/v1.mov',
      type: 'video/quicktime',
    };
    render(<FileGrid {...baseProps} files={[video]} folders={[]} />);

    expect(screen.getByTestId('video-play-overlay')).toBeTruthy();
  });

  it('shows no play overlay for image files', () => {
    render(<FileGrid {...baseProps} files={[file('f1', 'alpha.png')]} folders={[]} />);

    expect(screen.queryByTestId('video-play-overlay')).toBeNull();
  });

  it('shows design identity, thumbnail, and known duration without treating the design as a rendered video', () => {
    const design = {
      ...file('d1', 'snapshot.pdesign'),
      name: 'snapshot.pdesign',
      path: '/uploads/snapshot.pdesign',
      type: 'document',
      thumbnail: '/thumbnails/snapshot.png',
      metadata: { kind: 'template' as const, mode: 'video' as const, durationMs: 65_000 },
    };
    const { container } = render(<FileGrid {...baseProps} files={[design]} folders={[]} />);

    expect(screen.getByRole('img').getAttribute('src')).toContain('url=%2Fthumbnails%2Fsnapshot.png');
    expect(screen.getByText('Video template')).toBeTruthy();
    expect(screen.getByTestId('video-duration-badge').textContent).toBe('1:05');
    expect(screen.queryByTestId('video-play-overlay')).toBeNull();
    expect(container.querySelector('img[src="/uploads/snapshot.pdesign"]')).toBeNull();
  });

  it('uses an intentional document fallback rather than a broken image', () => {
    const documentFile = {
      ...file('doc', 'report.pdf'),
      name: 'report.pdf',
      path: '/uploads/report.pdf',
      type: 'document',
    };
    const { container } = render(<FileGrid {...baseProps} files={[documentFile]} folders={[]} />);
    expect(screen.getByText('No preview available')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });

  it('loads legacy video duration from metadata without preloading video content', () => {
    const video = {
      ...file('v1', 'clip.webm'),
      name: 'v1.webm',
      path: '/uploads/v1.webm',
      type: 'video',
    };
    const { container } = render(<FileGrid {...baseProps} files={[video]} folders={[]} />);
    const probe = container.querySelector('video.hidden') as HTMLVideoElement;
    expect(probe.getAttribute('preload')).toBe('metadata');
    Object.defineProperty(probe, 'duration', { configurable: true, value: 61.2 });
    fireEvent.loadedMetadata(probe);
    expect(screen.getByTestId('video-duration-badge').textContent).toBe('1:01');
  });

  it('makes file tiles inert while filesInert, but leaves folder tiles live', () => {
    // While the next folder loads, the visible file tiles are the previous
    // folder's — clicks there must not land. Folder tiles already reflect the
    // new folder, so they stay interactive.
    const onFolderOpen = vi.fn();
    render(
      <FileGrid
        {...baseProps}
        files={[file('f1', 'alpha.png')]}
        folders={[folder('d1', 'Brand')]}
        onFolderOpen={onFolderOpen}
        filesInert
      />
    );

    const inertRegion = document.querySelector('[aria-busy="true"]') as HTMLElement;
    expect(inertRegion).toBeTruthy();
    expect(inertRegion.className).toContain('pointer-events-none');
    expect(inertRegion.textContent).toContain('alpha.png');

    fireEvent.click(screen.getByLabelText('Open folder Brand'));
    expect(onFolderOpen).toHaveBeenCalledWith('d1');
  });
});
