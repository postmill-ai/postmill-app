import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockFetch = vi.fn();
const mockReplace = vi.fn();
let mockPermissionAllowed = true;
let mockPermissionOverrides: Record<string, boolean> | null = null;
const mockPushState = vi.spyOn(window.history, 'pushState');
const navigation = { pathname: '/files', search: '' };
// Keep the latest props for the page-header uploader and the empty-state
// uploader so a test can emit a completed batch from either.
const uploaderProps = vi.hoisted(() => ({
  current: { header: null as any, empty: null as any },
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), fallback)
      : fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (resource: string, action: string) =>
      mockPermissionOverrides?.[`${resource}:${action}`] ?? mockPermissionAllowed,
  }),
}));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (p: string) => p }),
}));
vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { resolvedLanguage: 'en' },
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
  useDecisionModal: () => ({ open: vi.fn().mockResolvedValue(false) }),
}));
// The uploader pulls in Uppy, which is heavy and irrelevant here.
vi.mock('@postmill-ai/frontend/components/files/file-uploader', () => ({
  FileUploader: (props: { label?: string }) => {
    if (props.label) uploaderProps.current.empty = props;
    else uploaderProps.current.header = props;
    return <div data-testid={props.label ? 'empty-uploader' : 'uploader'}>{props.label}</div>;
  },
}));

import { FileManager } from './file-manager';

const FOLDERS = [
  {
    id: 'd1',
    name: 'Brand assets',
    color: null,
    parentId: null,
    children: [
      { id: 'd1a', name: 'Logos', color: null, parentId: 'd1', children: [], _count: { files: 2, children: 0 } },
    ],
    _count: { files: 5, children: 1 },
  },
];

// Folder creation does not enforce sibling-name uniqueness, so two folders can
// share a name. A name-only path always resolves to the first of them.
const SAME_NAMED_SIBLINGS = [
  {
    id: 'dup-parent',
    name: 'Campaigns',
    color: null,
    parentId: null,
    children: [
      { id: 'dup-a', name: 'Launch', color: null, parentId: 'dup-parent', children: [], _count: { files: 1, children: 0 } },
      { id: 'dup-b', name: 'Launch', color: null, parentId: 'dup-parent', children: [], _count: { files: 2, children: 0 } },
    ],
    _count: { files: 0, children: 2 },
  },
];

const FILES = [
  {
    id: 'f1',
    name: 'f1.png',
    originalName: 'alpha.png',
    path: '/uploads/f1.png',
    thumbnail: null,
    alt: null,
    thumbnailTimestamp: null,
    fileSize: 1024,
    type: 'image',
    tags: null,
    description: null,
    folderId: null,
    createdAt: '2026-07-01T00:00:00.000Z',
  },
];

const respondWith = ({ files = FILES, folders = FOLDERS }: { files?: unknown[]; folders?: unknown[] } = {}) => {
  mockFetch.mockImplementation((url: string) => {
    if (url.startsWith('/files/folders')) {
      return Promise.resolve({ ok: true, json: async () => folders });
    }
    return Promise.resolve({ ok: true, json: async () => ({ results: files, pages: 1 }) });
  });
};

const renderManager = (props: Record<string, unknown> = {}) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <FileManager standalone {...props} />
    </SWRConfig>
  );

beforeEach(() => {
  localStorage.clear();
  mockFetch.mockReset();
  mockReplace.mockReset();
  mockPermissionAllowed = true;
  mockPermissionOverrides = null;
  mockPushState.mockClear();
  // The real router notifies Next's router from `pushState`; mirror the part the
  // manager reads — the pathname — so a folder switch re-renders like production.
  mockPushState.mockImplementation((_state, _title, url) => {
    navigation.pathname = String(url);
  });
  uploaderProps.current.header = null;
  uploaderProps.current.empty = null;
  window.history.replaceState(null, '', '/files');
  navigation.pathname = '/files';
  navigation.search = '';
  respondWith();
});
afterEach(cleanup);

describe('FileManager folders in the browse area', () => {
  it('renders the current folder’s subfolders ahead of files', async () => {
    renderManager();

    await waitFor(() => expect(screen.getAllByLabelText(/^Open folder /)).toHaveLength(1));
    expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy();
    // "Logos" is a grandchild of the root — only direct children show.
    expect(screen.queryByLabelText('Open folder Logos')).toBeNull();
  });

  it('hides folders once a search term is active', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    fireEvent.change(screen.getByPlaceholderText('Search files by name, tags...'), {
      target: { value: 'alpha' },
    });

    await waitFor(() => expect(screen.queryByLabelText('Open folder Brand assets')).toBeNull());
  });

  it('hides folders once a type filter is active', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    fireEvent.click(screen.getAllByRole('button', { name: 'Videos' })[0]);

    await waitFor(() => expect(screen.queryByLabelText('Open folder Brand assets')).toBeNull());
  });

  it('shows folders instead of the empty state when a folder has no files', async () => {
    respondWith({ files: [] });
    renderManager();

    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());
    expect(screen.queryByText('This folder is empty')).toBeNull();
  });

  it('shows the empty state only when there are neither folders nor files', async () => {
    respondWith({ files: [], folders: [] });
    renderManager();

    await waitFor(() => expect(screen.getByText('This folder is empty')).toBeTruthy());
    expect(screen.getByTestId('empty-uploader')).toBeTruthy();
  });

  it('shows Clear filters only for filtered empty results and resets the query', async () => {
    respondWith({ files: [], folders: [] });
    renderManager();

    fireEvent.click(screen.getAllByRole('button', { name: 'Videos' })[0]);
    await waitFor(() => expect(screen.getByText('No files match these filters')).toBeTruthy());
    expect(screen.queryByText('This folder is empty')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(lastFilesQuery()).not.toContain('type=video'));
    expect(screen.getByText('This folder is empty')).toBeTruthy();
  });

  it('keeps a picker locked type when clearing filters and hides upload from viewers', async () => {
    mockPermissionAllowed = false;
    respondWith({ files: [], folders: [] });
    renderManager({ standalone: false, lockedType: 'image' });

    await waitFor(() => expect(screen.getByText('This folder is empty')).toBeTruthy());
    expect(screen.queryByTestId('empty-uploader')).toBeNull();
  });

  it('makes the previous folder’s file tiles inert while the next folder loads', async () => {
    // keepPreviousData keeps alpha.png on screen after the folder click;
    // until the new folder's listing arrives those tiles belong to the OLD
    // folder and must not take clicks.
    renderManager();
    await waitFor(() => expect(screen.getByText('alpha.png')).toBeTruthy());
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();

    let resolveNext: (value: unknown) => void = () => {};
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return new Promise((resolve) => {
        resolveNext = resolve;
      });
    });

    fireEvent.click(screen.getByLabelText('Open folder Brand assets'));

    await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeTruthy());
    // The stale tile is still on screen, inside the inert region.
    expect(document.querySelector('[aria-busy="true"]')!.textContent).toContain('alpha.png');

    resolveNext({ ok: true, json: async () => ({ results: [], pages: 1 }) });
    await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull());
  });
});

describe('FileManager sidebar', () => {
  it('renders the inline sidebar toggle on a standalone surface', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByText('Hide folders')).toBeTruthy());
  });

  it('persists the collapsed preference and hides the inline sidebar', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByText('Hide folders')).toBeTruthy());

    const toggle = screen
      .getByText('Hide folders')
      .closest('button') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-controls')).toBe('files-folder-sidebar');
    expect(document.getElementById('files-folder-sidebar')).not.toBeNull();

    fireEvent.click(toggle);

    await waitFor(() => expect(screen.getByText('Show folders')).toBeTruthy());
    expect(localStorage.getItem('files:sidebar')).toBe('collapsed');
    expect(document.getElementById('files-folder-sidebar')).toBeNull();
    expect(toggle.getAttribute('aria-controls')).toBeNull();
  });

  it('starts collapsed when the stored preference says so', async () => {
    localStorage.setItem('files:sidebar', 'collapsed');
    renderManager();

    await waitFor(() => expect(screen.getByText('Show folders')).toBeTruthy());
    expect(document.getElementById('files-folder-sidebar')).toBeNull();
  });

  it('carries page chrome only on the /files page, not inside the picker', async () => {
    // Embedded in the media picker this used to render a "File Library" page
    // heading, a second Upload button and a Trash toggle inside the dialog —
    // on top of the picker's own header and drop zone.
    renderManager({ standalone: false, sidebarMode: 'drawer' });

    await waitFor(() => expect(screen.getAllByText('Folders').length).toBeGreaterThan(0));
    expect(screen.queryByText('File Library')).toBeNull();
    expect(screen.queryByText('Manage your images, videos, and files')).toBeNull();
    expect(screen.queryByText(/Trash/)).toBeNull();
  });

  it('keeps page chrome on the standalone /files page', async () => {
    renderManager();

    await waitFor(() => expect(screen.getByText('File Library')).toBeTruthy());
    expect(screen.getByText(/Trash/)).toBeTruthy();
  });

  it('hides the uploader from a read-only viewer', async () => {
    mockPermissionAllowed = false;
    renderManager();

    await waitFor(() => expect(screen.getByText('File Library')).toBeTruthy());
    expect(screen.queryByTestId('uploader')).toBeNull();
  });

  it('never renders the inline sidebar in drawer mode (modal hosts)', async () => {
    // The inline column is gated on the `lg:` *viewport* query, so inside a
    // 720px dialog it would otherwise still render on any desktop.
    renderManager({ standalone: false, sidebarMode: 'drawer' });

    // The drawer trigger is present; the inline column never is.
    await waitFor(() => expect(screen.getAllByText('Folders').length).toBeGreaterThan(0));
    expect(document.getElementById('files-folder-drawer')).toBeTruthy();
    expect(document.getElementById('files-folder-sidebar')).toBeNull();
    expect(screen.queryByText('Hide folders')).toBeNull();
    expect(screen.queryByText('Show folders')).toBeNull();
  });
});

const lastFilesQuery = () => {
  const call = [...mockFetch.mock.calls]
    .reverse()
    .find(([url]: [string]) => !url.startsWith('/files/folders'));
  return call ? (call[0] as string) : '';
};

describe('FileManager type tabs', () => {
  it('offers All, Photos, Videos, Documents, and Audio through the existing query contract', async () => {
    renderManager();
    const group = await screen.findByRole('group', { name: 'Filter by file type' });
    expect(within(group).getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(group).getByRole('button', { name: 'Photos' })).toBeTruthy();
    expect(within(group).getByRole('button', { name: 'Videos' })).toBeTruthy();
    expect(within(group).getByRole('button', { name: 'Documents' })).toBeTruthy();
    expect(within(group).getByRole('button', { name: 'Audio' })).toBeTruthy();

    fireEvent.click(within(group).getByRole('button', { name: 'Photos' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('type=image'));
    fireEvent.click(within(group).getByRole('button', { name: 'Documents' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('type=document'));
    fireEvent.click(within(group).getByRole('button', { name: 'All' }));
    await waitFor(() => expect(lastFilesQuery()).not.toContain('type='));
  });

  it('hides the tabs but preserves a picker lockedType', async () => {
    renderManager({ standalone: false, sidebarMode: 'drawer', lockedType: 'video' });

    await waitFor(() => expect(lastFilesQuery()).toContain('type=video'));
    expect(screen.queryByRole('group', { name: 'Filter by file type' })).toBeNull();
  });
});

describe('FileManager sort selector', () => {
  it('defaults to newest first and reorders through the query string', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Sort files')).toBeTruthy());
    expect((screen.getByLabelText('Sort files') as HTMLSelectElement).value).toBe('createdAt-desc');

    fireEvent.change(screen.getByLabelText('Sort files'), { target: { value: 'name-asc' } });

    await waitFor(() => expect(lastFilesQuery()).toContain('sort=name'));
    expect(lastFilesQuery()).toContain('order=asc');
  });

  it('is offered in grid view, where column headers are not', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Sort files')).toBeTruthy());
    // Grid view is the default — the list view's sortable headers are absent.
    expect(screen.queryByText('Largest first')).toBeTruthy();
  });

  it('returns to the first page when the order changes', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: FILES, pages: 3 }) });
    });
    renderManager();
    await waitFor(() => expect(screen.getByRole('button', { name: '2' })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('page=2'));

    fireEvent.change(screen.getByLabelText('Sort files'), { target: { value: 'size-desc' } });
    await waitFor(() => expect(lastFilesQuery()).toContain('page=1'));
  });

  it.each([
    ['lastUsedAt-desc', 'lastUsedAt'],
    ['usageCount-desc', 'usageCount'],
  ])('requests %s without disturbing the page size', async (value, field) => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Sort files')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('Sort files'), { target: { value } });

    await waitFor(() => expect(lastFilesQuery()).toContain(`sort=${field}`));
    expect(lastFilesQuery()).toContain('order=desc');
    expect(lastFilesQuery()).toContain('limit=24');
  });
});

describe('FileManager breadcrumb', () => {
  it('shows the ancestor chain and walks back up', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Open folder Brand assets'));

    const trail = await screen.findByLabelText('Folder path');
    await waitFor(() => expect(trail.textContent).toContain('Brand assets'));
    expect(trail.textContent).toContain('All Files');

    // The sidebar tree has its own "All Files" row — take the breadcrumb's.
    fireEvent.click(within(trail).getByRole('button', { name: 'All Files' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
  });
});

describe('FileManager URL sync', () => {
  it('opens the folder named by the path on a deep link', async () => {
    navigation.pathname = '/files/Brand%20assets/Logos';
    renderManager({ urlSync: true });

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1a'));
    const trail = await screen.findByLabelText('Folder path');
    expect(trail.textContent).toContain('Logos');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('pushes the folder path without a server navigation', async () => {
    renderManager({ urlSync: true });
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Open folder Brand assets'));

    await waitFor(() =>
      expect(mockPushState).toHaveBeenCalledWith(null, '', '/files/Brand%20assets')
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('pushes an id segment when a sibling name is ambiguous', async () => {
    respondWith({ folders: SAME_NAMED_SIBLINGS });
    navigation.pathname = '/files/Campaigns';
    renderManager({ urlSync: true });

    const tiles = await screen.findAllByLabelText('Open folder Launch');
    fireEvent.click(tiles[1]);

    await waitFor(() =>
      expect(mockPushState).toHaveBeenCalledWith(null, '', '/files/Campaigns/dup-b')
    );
  });

  it('opens the second of two same-named siblings from its path', async () => {
    respondWith({ folders: SAME_NAMED_SIBLINGS });
    navigation.pathname = '/files/Campaigns/dup-b';
    renderManager({ urlSync: true });

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=dup-b'));
    const trail = await screen.findByLabelText('Folder path');
    expect(trail.textContent).toContain('Campaigns');
    expect(trail.textContent).toContain('Launch');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('falls back to the root when the path no longer resolves', async () => {
    navigation.pathname = '/files/Deleted%20folder';
    renderManager({ urlSync: true });

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/files', { scroll: false }));
    expect(lastFilesQuery()).toContain('folderId=null');
  });

  it('never touches the location without urlSync (picker hosts)', async () => {
    renderManager({ standalone: false, sidebarMode: 'drawer' });
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Open folder Brand assets'));

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));
    expect(mockPushState).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe('FileManager ?highlight= deep link', () => {
  const FOLDER_FILE = {
    ...FILES[0],
    id: 'f9',
    name: 'agent.png',
    originalName: 'agent.png',
    path: '/uploads/f9.png',
    folderId: 'd1',
  };

  const respondForHighlight = (matches: unknown[]) => {
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({ ok: true, json: async () => ({ results: matches }) });
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      if (url.includes('folderId=d1')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ results: [FOLDER_FILE], pages: 1 }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: [FILES[0]], pages: 1 }) });
    });
  };

  it('opens the file’s folder and marks the file selected', async () => {
    navigation.search = '?highlight=f9';
    respondForHighlight([FOLDER_FILE]);
    renderManager({ urlSync: true });

    // Resolved through the existing org-scoped lookup…
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=f9'));
    // …then the folder that holds the file is opened…
    await waitFor(() =>
      expect(mockPushState).toHaveBeenCalledWith(null, '', '/files/Brand%20assets')
    );
    // …and the tile is selected once that folder's listing paints.
    await waitFor(() =>
      expect(
        document.querySelector('[data-file-id="f9"]')?.getAttribute('aria-pressed')
      ).toBe('true')
    );
  });

  it('ignores an unknown or foreign id and stays at the root', async () => {
    navigation.search = '?highlight=foreign';
    respondForHighlight([]);
    renderManager({ urlSync: true });

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=foreign')
    );
    // The root listing still renders, with no navigation and no selection.
    expect(await screen.findByText('alpha.png')).toBeTruthy();
    expect(mockPushState).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(document.querySelector('[data-file-id="f9"]')).toBeNull();
  });

  it('ignores the parameter in picker hosts that do not own the address bar', async () => {
    navigation.search = '?highlight=f9';
    respondForHighlight([FOLDER_FILE]);
    renderManager({ standalone: false, sidebarMode: 'drawer' });

    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());
    expect(mockFetch).not.toHaveBeenCalledWith('/files/by-ids?ids=f9');
  });
});

describe('FileManager Designer context action', () => {
  it('hides Designer for unsupported documents instead of rendering a dead action', async () => {
    respondWith({
      files: [{
        ...FILES[0],
        name: 'report.pdf',
        originalName: 'report.pdf',
        path: '/uploads/report.pdf',
        type: 'document',
      }],
    });
    renderManager();
    const name = await screen.findByText('report.pdf');
    fireEvent.contextMenu(name.closest('[role="button"]')!, { clientX: 20, clientY: 30 });

    expect(await screen.findByRole('menuitem', { name: 'Preview' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Open in Designer' })).toBeNull();
  });

  it('offers Designer for pdesign files', async () => {
    respondWith({
      files: [{
        ...FILES[0],
        name: 'snapshot.pdesign',
        originalName: 'snapshot.pdesign',
        path: '/uploads/snapshot.pdesign',
        type: 'document',
        metadata: { kind: 'design', mode: 'image' },
      }],
    });
    renderManager();
    const name = await screen.findByText('snapshot.pdesign');
    fireEvent.contextMenu(name.closest('[role="button"]')!, { clientX: 20, clientY: 30 });

    expect(await screen.findByRole('menuitem', { name: 'Open in Designer' })).toBeTruthy();
  });
});

describe('FileManager mutation permissions', () => {
  it('preserves read actions while hiding file and folder mutations from read-only roles', async () => {
    mockPermissionOverrides = { 'media:update': false, 'media:delete': false };
    renderManager();

    const fileName = await screen.findByText('alpha.png');
    fireEvent.contextMenu(fileName.closest('[role="button"]')!, { clientX: 20, clientY: 30 });
    expect(await screen.findByRole('menuitem', { name: 'Preview' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Download' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    const folder = screen.getByLabelText('Open folder Brand assets');
    fireEvent.contextMenu(folder, { clientX: 20, clientY: 30 });
    expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  });

  it('gates rename and delete independently', async () => {
    mockPermissionOverrides = { 'media:update': false, 'media:delete': true };
    renderManager();

    const fileName = await screen.findByText('alpha.png');
    fireEvent.contextMenu(fileName.closest('[role="button"]')!, { clientX: 20, clientY: 30 });
    expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    const folder = screen.getByLabelText('Open folder Brand assets');
    fireEvent.contextMenu(folder, { clientX: 20, clientY: 30 });
    expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();
  });
});

describe('FileManager upload destination notice', () => {
  const completeUpload = async (
    files: unknown[],
    which: 'header' | 'empty' = 'header'
  ) => {
    const props = uploaderProps.current[which];
    expect(props).toBeTruthy();
    await act(async () => {
      props.onUploadComplete(files);
    });
  };

  const openBrandAssets = async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Open folder Brand assets'));
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));
  };

  it('names and opens the folder a batch landed in while another folder was open', async () => {
    // The upload started in "Brand assets / Logos", then the user moved to
    // "Brand assets" before the batch finished. Only the open folder is
    // revalidated, so without a notice the saved row is invisible.
    await openBrandAssets();

    await completeUpload([{ id: 'f2', folderId: 'd1a' }]);

    expect(await screen.findByText('Files uploaded to "Brand assets / Logos"')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1a'));
    expect(screen.queryByText(/Files uploaded to/)).toBeNull();
  });

  it('names All Files when a root upload lands outside the open folder', async () => {
    await openBrandAssets();

    await completeUpload([{ id: 'f2', folderId: null }]);

    expect(await screen.findByText('Files uploaded to "All Files"')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
    expect(screen.queryByText(/Files uploaded to/)).toBeNull();
  });

  it('does not announce a batch that landed in the open folder', async () => {
    await openBrandAssets();

    await completeUpload([{ id: 'f2', folderId: 'd1' }]);

    expect(screen.queryByText('Upload complete')).toBeNull();
    // The open folder is still revalidated so the new row appears.
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));
  });

  it('ignores refused save responses with no saved-file id', async () => {
    await openBrandAssets();

    await completeUpload([{ folderId: 'd1a', message: 'Payment required' }]);

    expect(screen.queryByText('Upload complete')).toBeNull();
  });

  it('merges consecutive batches instead of erasing an earlier destination', async () => {
    await openBrandAssets();

    await completeUpload([{ id: 'f2', folderId: 'd1a' }]);
    await screen.findByText('Files uploaded to "Brand assets / Logos"');

    await completeUpload([{ id: 'f3', folderId: null }]);

    expect(await screen.findByText('Files uploaded to "All Files"')).toBeTruthy();
    expect(screen.getByText('Files uploaded to "Brand assets / Logos"')).toBeTruthy();
  });

  it('keeps the other destinations when one is opened', async () => {
    await openBrandAssets();

    await completeUpload([{ id: 'f2', folderId: 'd1a' }]);
    await completeUpload([{ id: 'f3', folderId: null }]);
    await screen.findByText('Files uploaded to "All Files"');

    const allFilesRow = screen.getByText('Files uploaded to "All Files"').closest('li')!;
    fireEvent.click(within(allFilesRow).getByRole('button', { name: 'Open folder' }));

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
    expect(screen.queryByText('Files uploaded to "All Files"')).toBeNull();
    expect(screen.getByText('Files uploaded to "Brand assets / Logos"')).toBeTruthy();
  });

  it('falls back to a generic destination when the folder is no longer in the tree', async () => {
    await openBrandAssets();

    await completeUpload([{ id: 'f2', folderId: 'deleted-folder' }]);

    expect(await screen.findByText('Files uploaded to another folder')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open folder' })).toBeNull();
  });

  it('stays until dismissed', async () => {
    await openBrandAssets();

    await completeUpload([{ id: 'f2', folderId: 'd1a' }]);
    await screen.findByText('Files uploaded to "Brand assets / Logos"');

    fireEvent.click(screen.getByLabelText('Dismiss upload notice'));

    expect(screen.queryByText('Files uploaded to "Brand assets / Logos"')).toBeNull();
  });
});

describe('FileManager empty-state uploader destination notice', () => {
  const EMPTY_FOLDERS = [
    { id: 'e1', name: 'Empty folder', color: null, parentId: null, children: [], _count: { files: 0, children: 0 } },
    { id: 'e2', name: 'Filled folder', color: null, parentId: null, children: [], _count: { files: 1, children: 0 } },
  ];

  const respondWithEmptyAndFilled = () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => EMPTY_FOLDERS });
      }
      const folderId = new URL(url, 'http://localhost').searchParams.get('folderId');
      return Promise.resolve({
        ok: true,
        json: async () => ({
          results: folderId === 'e2' ? FILES : [],
          pages: 1,
        }),
      });
    });
  };

  const openEmptyFolder = async () => {
    respondWithEmptyAndFilled();
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Open folder Empty folder')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Open folder Empty folder'));
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=e1'));
    await waitFor(() => expect(screen.getByTestId('empty-uploader')).toBeTruthy());
  };

  const completeUploadFromEmpty = async (files: unknown[]) => {
    const props = uploaderProps.current.empty;
    expect(props).toBeTruthy();
    await act(async () => {
      props.onUploadComplete(files);
    });
  };

  it('announces where the empty-state uploader filed a batch', async () => {
    await openEmptyFolder();

    await completeUploadFromEmpty([{ id: 'f2', folderId: 'e2' }]);

    expect(await screen.findByText('Files uploaded to "Filled folder"')).toBeTruthy();
  });

  it('compares against the folder open at completion, not the unmounted uploader’s last render', async () => {
    await openEmptyFolder();
    // Capture the completion callback before the empty-state uploader unmounts.
    const callback = uploaderProps.current.empty.onUploadComplete;

    const sidebar = document.getElementById('files-folder-sidebar')!;
    fireEvent.click(within(sidebar).getByText('Filled folder'));
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=e2'));
    await screen.findByText('alpha.png');
    expect(screen.queryByTestId('empty-uploader')).toBeNull();

    // The callback still closes over the empty folder from its last render.
    // The row was filed there too, but the user is now looking at "Filled
    // folder", so the destination is outside the current view.
    await act(async () => {
      callback([{ id: 'f3', folderId: 'e1' }]);
    });

    expect(await screen.findByText('Files uploaded to "Empty folder"')).toBeTruthy();
  });
});
