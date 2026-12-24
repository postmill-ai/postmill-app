import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockFetch = vi.fn();
const mockReplace = vi.fn();
const mockOpenModal = vi.fn();
let mockPermissionAllowed = true;
let mockPermissionOverrides: Record<string, boolean> | null = null;
const mockPushState = vi.spyOn(window.history, 'pushState');
const navigation = { pathname: '/files', search: '' };
const toasterShow = vi.hoisted(() => vi.fn());
const uploaderPropsRef = vi.hoisted(() => ({
  current: null as any,
  open: vi.fn(),
  mounts: 0,
}));
const translationCalls = vi.hoisted(
  () => [] as { key: string; fallback: string; vars?: Record<string, unknown> }[]
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) => {
    translationCalls.push({ key: _key, fallback, vars });
    return vars
      ? Object.entries(vars).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), fallback)
      : fallback;
  },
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
  useToaster: () => ({ show: toasterShow }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal, closeAll: vi.fn() }),
  useDecisionModal: () => ({ open: vi.fn().mockResolvedValue(false) }),
}));
// The uploader pulls in Uppy, which is heavy and irrelevant here. Keep the
// latest props for the page's single uploader and expose its imperative handle
// so the empty-state action can drive it.
vi.mock('@postmill-ai/frontend/components/files/file-uploader', async () => {
  const React = await import('react');
  return {
    FileUploader: React.forwardRef(function FileUploaderMock(props: any, ref: any) {
      React.useImperativeHandle(ref, () => ({ open: () => uploaderPropsRef.open() }));
      React.useEffect(() => {
        uploaderPropsRef.current = props;
      });
      React.useEffect(() => {
        uploaderPropsRef.mounts += 1;
        return () => {
          uploaderPropsRef.mounts -= 1;
        };
      }, []);
      return <div data-testid="uploader" />;
    }),
  };
});

import { FileManager } from './file-manager';

const FOLDERS = [
  {
    id: 'd1',
    name: 'Brand assets',
    color: null as null,
    parentId: null as null,
    children: [
      { id: 'd1a', name: 'Logos', color: null as null, parentId: 'd1', children: [] as never[], _count: { files: 2, children: 0 } },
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
    color: null as null,
    parentId: null as null,
    children: [
      { id: 'dup-a', name: 'Launch', color: null as null, parentId: 'dup-parent', children: [] as never[], _count: { files: 1, children: 0 } },
      { id: 'dup-b', name: 'Launch', color: null as null, parentId: 'dup-parent', children: [] as never[], _count: { files: 2, children: 0 } },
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
    thumbnail: null as null,
    alt: null as null,
    thumbnailTimestamp: null as null,
    fileSize: 1024,
    type: 'image',
    tags: null as null,
    description: null as null,
    folderId: null as null,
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

const managerTree = (props: Record<string, unknown> = {}) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    <FileManager standalone {...props} />
  </SWRConfig>
);

const renderManager = (props: Record<string, unknown> = {}) =>
  render(managerTree(props));

beforeEach(() => {
  localStorage.clear();
  mockFetch.mockReset();
  mockReplace.mockReset();
  mockOpenModal.mockReset();
  mockPermissionAllowed = true;
  mockPermissionOverrides = null;
  mockPushState.mockClear();
  // The real router notifies Next's router from `pushState`; mirror the part the
  // manager reads — the pathname — so a folder switch re-renders like production.
  mockPushState.mockImplementation((_state, _title, url) => {
    navigation.pathname = String(url);
  });
  toasterShow.mockReset();
  uploaderPropsRef.current = null;
  uploaderPropsRef.open.mockReset();
  uploaderPropsRef.mounts = 0;
  translationCalls.length = 0;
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
    expect(screen.getByRole('button', { name: 'Upload your first file' })).toBeTruthy();
    expect(screen.getAllByTestId('uploader')).toHaveLength(1);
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
    expect(screen.queryByRole('button', { name: 'Upload your first file' })).toBeNull();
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

    resolveNext({ ok: true, json: async () => ({ results: [] as never[], pages: 1 }) });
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

    await waitFor(() =>
      expect(screen.getByText('Manage your images, videos, and files')).toBeTruthy()
    );
    // The app header already names the page "Files"; no second title here.
    expect(screen.queryByText('File Library')).toBeNull();
    expect(screen.getByText(/Trash/)).toBeTruthy();
  });

  it('hides the uploader from a read-only viewer', async () => {
    mockPermissionAllowed = false;
    renderManager();

    await waitFor(() =>
      expect(screen.getByText('Manage your images, videos, and files')).toBeTruthy()
    );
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

describe('FileManager empty-state upload', () => {
  it('refreshes the grid when a batch started from the empty state completes', async () => {
    respondWith({ files: [], folders: [] });
    renderManager();

    const start = await screen.findByRole('button', { name: 'Upload your first file' });
    // One uploader stays mounted for the page; the empty-state button drives it.
    expect(screen.getAllByTestId('uploader')).toHaveLength(1);
    expect(uploaderPropsRef.mounts).toBe(1);
    fireEvent.click(start);
    expect(uploaderPropsRef.open).toHaveBeenCalledTimes(1);

    // The listing becomes non-empty during the batch, so the empty state
    // unmounts while the upload keeps running on the page uploader.
    const inFlight = {
      ...FILES[0],
      id: 'in-flight',
      name: 'in-flight.png',
      originalName: 'in-flight.png',
    };
    respondWith({ files: [inFlight], folders: [] });
    const typeGroup = await screen.findByRole('group', { name: 'Filter by file type' });
    fireEvent.click(within(typeGroup).getByRole('button', { name: 'Videos' }));
    expect(await screen.findByText('in-flight.png')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Upload your first file' })).toBeNull();
    expect(uploaderPropsRef.mounts).toBe(1);

    // Completing the batch revalidates the listing and paints the saved row.
    const uploaded = {
      ...FILES[0],
      id: 'uploaded',
      name: 'uploaded.png',
      originalName: 'uploaded.png',
    };
    respondWith({ files: [uploaded, inFlight], folders: [] });
    const listingCalls = () =>
      mockFetch.mock.calls.filter(
        ([url]) => typeof url === 'string' && url.startsWith('/files?')
      ).length;
    const before = listingCalls();

    act(() =>
      uploaderPropsRef.current.onUploadComplete([{ id: uploaded.id, folderId: null }])
    );

    expect(await screen.findByText('uploaded.png')).toBeTruthy();
    expect(listingCalls()).toBeGreaterThan(before);
  });
});

describe('FileManager upload failure notice', () => {
  const completeUploadWithFailures = (
    files: { id?: string; folderId: string | null }[],
    failures: { name: string; message: string }[]
  ) => {
    act(() => uploaderPropsRef.current.onUploadComplete(files, failures));
  };

  const openBrandAssetsThenRoot = async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Open folder Brand assets'));
    const trail = await screen.findByLabelText('Folder path');
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));

    fireEvent.click(within(trail).getByRole('button', { name: 'All files' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
  };

  it('names the destination and the refused files in one warning for a partial batch', async () => {
    await openBrandAssetsThenRoot();
    completeUploadWithFailures(
      [{ id: 'f1', folderId: 'd1' }],
      [{ name: 'refused.png', message: 'Payment required' }]
    );

    await waitFor(() =>
      expect(toasterShow).toHaveBeenCalledWith(
        'Files uploaded to "Brand assets"; could not save refused.png',
        'warning',
        '/files/Brand%20assets',
        'Open folder'
      )
    );
    // The combined warning replaces a separate success toast, so the refusal
    // cannot be erased from the single-message toaster.
    expect(toasterShow).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Files uploaded to "Brand assets"')).toBeTruthy();
  });

  it('combines the multi-folder destination with the refused files', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    completeUploadWithFailures(
      [
        { id: 'f1', folderId: 'd1' },
        { id: 'f2', folderId: null },
      ],
      [{ name: 'refused.png', message: 'Payment required' }]
    );

    await waitFor(() =>
      expect(toasterShow).toHaveBeenCalledWith(
        'Files uploaded to multiple folders; could not save refused.png',
        'warning',
        undefined,
        undefined
      )
    );
  });

  it('keeps the per-file reason when nothing was saved', async () => {
    renderManager();
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    completeUploadWithFailures([], [{ name: 'refused.png', message: 'Payment required' }]);

    await waitFor(() =>
      expect(toasterShow).toHaveBeenCalledWith('Payment required', 'warning')
    );
  });
});

const lastFilesQuery = () => {
  const call = [...mockFetch.mock.calls]
    .reverse()
    .find(([url]) => !url.startsWith('/files/folders'));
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
    expect(trail.textContent).toContain('All files');

    // The sidebar tree has its own "All files" row — take the breadcrumb's.
    fireEvent.click(within(trail).getByRole('button', { name: 'All files' }));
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

  it('opens the folder named by a ?folderId link and rewrites it to the path', async () => {
    // Media-tool "Open in Files" links only know the folder id, so they link
    // to `/files?folderId=<id>`. The route must open that folder (KAN-1824)
    // and canonicalize the address bar to the path form it owns.
    navigation.search = '?folderId=d1a';
    renderManager({ urlSync: true });

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1a'));
    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith('/files/Brand%20assets/Logos', { scroll: false })
    );
    const trail = await screen.findByLabelText('Folder path');
    expect(trail.textContent).toContain('Logos');
  });

  it('rewrites a ?folderId link to an unambiguous id-segment path for duplicate siblings', async () => {
    respondWith({ folders: SAME_NAMED_SIBLINGS });
    navigation.search = '?folderId=dup-b';
    renderManager({ urlSync: true });

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=dup-b'));
    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith('/files/Campaigns/dup-b', { scroll: false })
    );
    const trail = await screen.findByLabelText('Folder path');
    expect(trail.textContent).toContain('Launch');
  });

  it('shows the root for a ?folderId that no longer exists', async () => {
    navigation.search = '?folderId=deleted-folder';
    renderManager({ urlSync: true });

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/files', { scroll: false }));
    expect(lastFilesQuery()).toContain('folderId=null');
  });

  it('ignores ?folderId in picker hosts that do not own the location', async () => {
    navigation.search = '?folderId=d1a';
    renderManager({ standalone: false, sidebarMode: 'drawer' });

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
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

  const respondForHighlight = (
    matches: Array<{ id: string; folderId?: string | null }>,
    pages = 1
  ) => {
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({ ok: true, json: async () => ({ results: matches }) });
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      const highlight = new URLSearchParams(url.split('?')[1] ?? '').get('highlight');
      const pinned = highlight
        ? matches.find((file) => file?.id === highlight)
        : undefined;
      // A file that sorts onto a later page is only returned when the server
      // pin is requested; without `highlight=` the first page lacks it.
      if (url.includes('folderId=d1')) {
        const results =
          pinned && pinned.folderId === 'd1' ? [pinned] : [];
        return Promise.resolve({
          ok: true,
          json: async () => ({ results, pages }),
        });
      }
      const results =
        pinned && (pinned.folderId ?? null) === null ? [pinned] : [FILES[0]];
      return Promise.resolve({ ok: true, json: async () => ({ results, pages }) });
    });
  };

  const revealPinnedFile = async (pages = 1) => {
    navigation.search = '?highlight=f9';
    respondForHighlight([FOLDER_FILE], pages);
    const rendered = renderManager({ urlSync: true });
    await waitFor(() =>
      expect(
        document.querySelector('[data-file-id="f9"]')?.getAttribute('aria-pressed')
      ).toBe('true')
    );
    return rendered;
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
    // …the listing asks the server to pin the highlighted file onto page 1…
    await waitFor(() =>
      expect(
        mockFetch.mock.calls.some(
          ([url]) =>
            typeof url === 'string' &&
            url.startsWith('/files?') &&
            url.includes('folderId=d1') &&
            url.includes('highlight=f9')
        )
      ).toBe(true)
    );
    // …and the tile is selected once that folder's listing paints.
    await waitFor(() =>
      expect(
        document.querySelector('[data-file-id="f9"]')?.getAttribute('aria-pressed')
      ).toBe('true')
    );
  });

  it('keeps the pinned file in the grid after the reveal and a revalidation', async () => {
    await revealPinnedFile();

    // A revalidation while the user stays on this view still carries the pin,
    // so the file that sorts onto a later page stays on screen.
    mockFetch.mockClear();
    act(() => uploaderPropsRef.current.onUploadComplete([]));
    await waitFor(() =>
      expect(
        mockFetch.mock.calls.some(
          ([url]) =>
            typeof url === 'string' &&
            url.startsWith('/files?') &&
            url.includes('folderId=d1') &&
            url.includes('highlight=f9')
        )
      ).toBe(true)
    );
    await waitFor(() =>
      expect(
        document.querySelector('[data-file-id="f9"]')?.getAttribute('aria-pressed')
      ).toBe('true')
    );
  });

  it('stops sending the highlight param when the sort changes after the reveal', async () => {
    navigation.search = '?highlight=f1';
    respondForHighlight([FILES[0]]);
    renderManager({ urlSync: true });

    await waitFor(() =>
      expect(
        document.querySelector('[data-file-id="f1"]')?.getAttribute('aria-pressed')
      ).toBe('true')
    );
    expect(
      mockFetch.mock.calls.some(
        ([url]) =>
          typeof url === 'string' &&
          url.startsWith('/files?') &&
          url.includes('highlight=f1')
      )
    ).toBe(true);

    mockFetch.mockClear();
    fireEvent.change(screen.getByLabelText('Sort files'), {
      target: { value: 'name-asc' },
    });

    await waitFor(() => expect(lastFilesQuery()).toContain('sort=name'));
    expect(lastFilesQuery()).not.toContain('highlight=');
    // The tile remains selected even though the listing is no longer pinned.
    expect(
      document.querySelector('[data-file-id="f1"]')?.getAttribute('aria-pressed')
    ).toBe('true');
  });

  it('stops sending the highlight param when the type filter changes after the reveal', async () => {
    await revealPinnedFile();
    mockFetch.mockClear();

    fireEvent.click(screen.getAllByRole('button', { name: 'Photos' })[0]);

    await waitFor(() => expect(lastFilesQuery()).toContain('type=image'));
    expect(lastFilesQuery()).not.toContain('highlight=');
  });

  it('stops sending the highlight param when the search changes after the reveal', async () => {
    await revealPinnedFile();
    mockFetch.mockClear();

    fireEvent.change(screen.getByPlaceholderText('Search files by name, tags...'), {
      target: { value: 'agent' },
    });

    await waitFor(() => expect(lastFilesQuery()).toContain('search=agent'));
    expect(lastFilesQuery()).not.toContain('highlight=');
  });

  it('stops sending the highlight param when the page changes after the reveal', async () => {
    await revealPinnedFile(2);
    mockFetch.mockClear();

    fireEvent.click(screen.getByRole('button', { name: '2' }));

    await waitFor(() => expect(lastFilesQuery()).toContain('page=2'));
    expect(lastFilesQuery()).not.toContain('highlight=');
  });

  it('keeps the pinned file when the already-active page number is clicked', async () => {
    await revealPinnedFile(2);
    mockFetch.mockClear();

    // Page 1 is the current page and remains a clickable button.
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const listingCalls = mockFetch.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/files?')
    );
    expect(
      listingCalls.every(([url]) => String(url).includes('highlight=f9'))
    ).toBe(true);
    expect(
      document.querySelector('[data-file-id="f9"]')?.getAttribute('aria-pressed')
    ).toBe('true');
  });

  it('keeps the pinned file when the already-active type tab is clicked', async () => {
    await revealPinnedFile();
    mockFetch.mockClear();

    // "All" is already active but OverflowTabs still renders it as a button.
    fireEvent.click(screen.getAllByRole('button', { name: 'All' })[0]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const listingCalls = mockFetch.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.startsWith('/files?')
    );
    expect(
      listingCalls.every(([url]) => String(url).includes('highlight=f9'))
    ).toBe(true);
    expect(
      document.querySelector('[data-file-id="f9"]')?.getAttribute('aria-pressed')
    ).toBe('true');
  });

  it('stops sending the highlight param when the folder changes after the reveal', async () => {
    const { rerender } = await revealPinnedFile();
    mockFetch.mockClear();

    const trail = await screen.findByLabelText('Folder path');
    fireEvent.click(within(trail).getByRole('button', { name: 'All files' }));
    // The real router re-renders on the pushed pathname; mirror that after the
    // mock pushState above updated `navigation.pathname`.
    rerender(managerTree({ urlSync: true }));

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
    expect(lastFilesQuery()).not.toContain('highlight=');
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

describe('FileManager upload destination labels', () => {
  it('labels the root uploader All files at /files', async () => {
    renderManager();
    await waitFor(() => expect(uploaderPropsRef.current).toBeTruthy());

    expect(uploaderPropsRef.current.folderId).toBeNull();
    expect(uploaderPropsRef.current.folderName).toBeNull();
    expect(uploaderPropsRef.current.folderHref).toBe('/files');
  });

  it('passes the full folder path and deep link to the uploader', async () => {
    navigation.pathname = '/files/Brand%20assets/Logos';
    renderManager({ urlSync: true });

    await waitFor(() =>
      expect(uploaderPropsRef.current?.folderName).toBe('Brand assets / Logos')
    );
    expect(uploaderPropsRef.current.folderId).toBe('d1a');
    expect(uploaderPropsRef.current.folderHref).toBe(
      '/files/Brand%20assets/Logos'
    );
  });

  it('updates the uploader destination when the user opens another folder', async () => {
    renderManager();
    await waitFor(() => expect(uploaderPropsRef.current).toBeTruthy());
    expect(uploaderPropsRef.current.folderId).toBeNull();

    fireEvent.click(screen.getByLabelText('Open folder Brand assets'));

    await waitFor(() =>
      expect(uploaderPropsRef.current.folderId).toBe('d1')
    );
    expect(uploaderPropsRef.current.folderName).toBe('Brand assets');
    expect(uploaderPropsRef.current.folderHref).toBe('/files/Brand%20assets');
  });
});

describe('FileManager file deep links', () => {
  it('opens the linked file and drops the one-shot query param', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    renderManager({ urlSync: true });

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=f1');
    expect(window.location.search).toBe('');
  });

  it('opens a linked file even when it is not on the current grid page', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({ ok: true, json: async () => ({ results: FILES }) });
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: [], pages: 1 }) });
    });

    renderManager({ urlSync: true });

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=f1');
    expect(window.location.search).toBe('');
  });

  it('opens the linked preview when an ordinary re-render happens before the lookup resolves', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    let resolveLookup: (value: unknown) => void = () => {};
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return new Promise((resolve) => {
          resolveLookup = resolve;
        });
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: FILES, pages: 1 }) });
    });

    renderManager({ urlSync: true });

    await waitFor(() => expect(screen.getByText('alpha.png')).toBeTruthy());
    expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=f1');

    // Any ordinary render rebuilds `handleFileClick`; that must not cancel the
    // lookup that is still waiting on the server.
    fireEvent.click(screen.getByText('Hide folders'));
    expect(mockOpenModal).not.toHaveBeenCalled();

    resolveLookup({ ok: true, json: async () => ({ results: FILES }) });

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    expect(window.location.search).toBe('');
  });

  it('clears a deep link that resolves to no file without opening a preview', async () => {
    navigation.search = '?fileId=missing';
    window.history.replaceState(null, '', '/files?fileId=missing');
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({ ok: true, json: async () => ({ results: [] }) });
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: FILES, pages: 1 }) });
    });

    renderManager({ urlSync: true });

    await waitFor(() => expect(window.location.search).toBe(''));
    expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=missing');
    expect(await screen.findByText('alpha.png')).toBeTruthy();
    expect(mockOpenModal).not.toHaveBeenCalled();
  });

  it('keeps the deep link when the lookup returns a non-OK response', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({ ok: false, status: 503, json: async () => null });
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: FILES, pages: 1 }) });
    });

    renderManager({ urlSync: true });

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=f1')
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mockOpenModal).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?fileId=f1');
  });

  it('keeps the deep link when the lookup request rejects', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.reject(new Error('network down'));
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: FILES, pages: 1 }) });
    });

    renderManager({ urlSync: true });

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/files/by-ids?ids=f1')
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mockOpenModal).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?fileId=f1');
  });

  it('retries the deep link after a transient lookup failure', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    let attempts = 0;
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        attempts += 1;
        if (attempts === 1) {
          return Promise.resolve({ ok: false, status: 503, json: async () => null });
        }
        return Promise.resolve({ ok: true, json: async () => ({ results: FILES }) });
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: FILES, pages: 1 }) });
    });

    const view = renderManager({ urlSync: true });

    await waitFor(() => expect(attempts).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(window.location.search).toBe('?fileId=f1');
    expect(mockOpenModal).not.toHaveBeenCalled();

    // Simulate the deep link effect re-running while the param is still
    // present (e.g. a retry/refresh) after the failed attempt reset its guard.
    navigation.search = '';
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <FileManager standalone urlSync />
      </SWRConfig>
    );
    navigation.search = '?fileId=f1';
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <FileManager standalone urlSync />
      </SWRConfig>
    );

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    expect(attempts).toBe(2);
    expect(window.location.search).toBe('');
  });

  it('ignores a deep link when the grid is not url-synced', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    renderManager();

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockOpenModal).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalledWith('/files/by-ids?ids=f1');
  });

  it('preserves the URL hash when consuming the deep link', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1#details');
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        return Promise.resolve({ ok: true, json: async () => ({ results: FILES }) });
      }
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: [], pages: 1 }) });
    });

    renderManager({ urlSync: true });

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('#details');
  });

  it('opens the same file again after the one-shot param was consumed', async () => {
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    const view = renderManager({ urlSync: true });

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));

    navigation.search = '';
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <FileManager standalone urlSync />
      </SWRConfig>
    );
    navigation.search = '?fileId=f1';
    window.history.replaceState(null, '', '/files?fileId=f1');
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <FileManager standalone urlSync />
      </SWRConfig>
    );

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(2));
  });
});

describe('FileManager upload destination notice', () => {
  const completeUpload = (files: { id?: string; folderId?: string | null }[]) => {
    act(() => uploaderPropsRef.current.onUploadComplete(files));
  };

  const openFolder = async (name: string) => {
    fireEvent.click(await screen.findByLabelText(`Open folder ${name}`));
  };

  const backToAllFiles = async () => {
    const trail = await screen.findByLabelText('Folder path');
    fireEvent.click(within(trail).getByRole('button', { name: 'All files' }));
  };

  const startInBrandAssetsThenLeave = async () => {
    renderManager();
    await openFolder('Brand assets');
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));
    await backToAllFiles();
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
  };

  it('names the folder that received a batch after the user switched away', async () => {
    await startInBrandAssetsThenLeave();

    completeUpload([{ id: 'f1', folderId: 'd1' }, { id: 'f2', folderId: 'd1' }]);

    expect(await screen.findByText('Files uploaded to "Brand assets"')).toBeTruthy();
    expect(screen.getByText('Upload complete')).toBeTruthy();
    const noticeIcon = screen.getByText('Upload complete').closest('[role="status"]')?.querySelector('span[aria-hidden="true"]');
    expect(noticeIcon?.classList.contains('bg-(--positive)/15')).toBe(true);
    expect(noticeIcon?.classList.contains('text-(--positive)')).toBe(true);
    expect(noticeIcon?.classList.contains('bg-positive/15')).toBe(false);
    expect(noticeIcon?.classList.contains('text-positive')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));
    expect(screen.queryByText('Files uploaded to "Brand assets"')).toBeNull();
  });

  it('stays visible until dismissed', async () => {
    await startInBrandAssetsThenLeave();
    completeUpload([{ id: 'f1', folderId: 'd1' }]);
    await screen.findByText('Files uploaded to "Brand assets"');

    fireEvent.click(screen.getByLabelText('Dismiss upload notice'));

    expect(screen.queryByText('Files uploaded to "Brand assets"')).toBeNull();
  });

  it('does not add a notice when the batch landed in the open folder', async () => {
    renderManager();
    await openFolder('Brand assets');
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));

    completeUpload([{ id: 'f1', folderId: 'd1' }]);

    expect(screen.queryByText('Files uploaded to "Brand assets"')).toBeNull();
  });

  const openBrandAssets = async () => {
    renderManager();
    await openFolder('Brand assets');
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));
  };

  const searchFor = async (term: string) => {
    fireEvent.change(screen.getByPlaceholderText('Search files by name, tags...'), {
      target: { value: term },
    });
    await waitFor(() => expect(lastFilesQuery()).toContain(`search=${term}`));
  };

  it('keeps a destination notice when a search hides a same-folder batch', async () => {
    await openBrandAssets();
    await searchFor('no-match');

    completeUpload([{ id: 'f1', folderId: 'd1' }]);

    expect(await screen.findByText('Files uploaded to "Brand assets"')).toBeTruthy();
  });

  it('keeps a destination notice when a type filter hides a same-folder batch', async () => {
    await openBrandAssets();
    const group = await screen.findByRole('group', { name: 'Filter by file type' });
    fireEvent.click(within(group).getByRole('button', { name: 'Videos' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('type=video'));

    completeUpload([{ id: 'f1', folderId: 'd1' }]);

    expect(await screen.findByText('Files uploaded to "Brand assets"')).toBeTruthy();
  });

  it('keeps a destination notice when a same-folder batch lands on another page', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: FILES, pages: 3 }) });
    });
    await openBrandAssets();

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('page=2'));

    completeUpload([{ id: 'f1', folderId: 'd1' }]);

    expect(await screen.findByText('Files uploaded to "Brand assets"')).toBeTruthy();
  });

  it('keeps a destination notice when the order can put a new row on another page', async () => {
    await openBrandAssets();

    fireEvent.change(screen.getByLabelText('Sort files'), { target: { value: 'name-asc' } });
    await waitFor(() => expect(lastFilesQuery()).toContain('sort=name'));

    completeUpload([{ id: 'f1', folderId: 'd1' }]);

    expect(await screen.findByText('Files uploaded to "Brand assets"')).toBeTruthy();
  });

  it('widens the narrowed listing when the notice opens the same folder', async () => {
    await openBrandAssets();
    await searchFor('no-match');
    const group = await screen.findByRole('group', { name: 'Filter by file type' });
    fireEvent.click(within(group).getByRole('button', { name: 'Videos' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('type=video'));

    completeUpload([{ id: 'f1', folderId: 'd1' }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Open folder' }));

    await waitFor(() => {
      const query = lastFilesQuery();
      expect(query).toContain('folderId=d1');
      expect(query).toContain('page=1');
      expect(query).not.toContain('search=');
      expect(query).not.toContain('type=');
    });
    expect((screen.getByPlaceholderText('Search files by name, tags...') as HTMLInputElement).value).toBe('');
    expect(
      within(screen.getByRole('group', { name: 'Filter by file type' }))
        .getByRole('button', { name: 'All' })
        .getAttribute('aria-pressed')
    ).toBe('true');
    expect(screen.queryByText('Files uploaded to "Brand assets"')).toBeNull();
  });

  it('keeps the destination notice for a batch started from the empty state', async () => {
    respondWith({ files: [], folders: FOLDERS });
    renderManager();
    await openFolder('Brand assets');
    await openFolder('Logos');
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1a'));
    expect(screen.getByRole('button', { name: 'Upload your first file' })).toBeTruthy();

    await backToAllFiles();
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));

    // A batch started from the empty state finishes after the user leaves the
    // folder it was started in; the persistent destination notice still names it.
    act(() => uploaderPropsRef.current.onUploadComplete([{ id: 'f1', folderId: 'd1a' }]));

    expect(await screen.findByText('Files uploaded to "Brand assets / Logos"')).toBeTruthy();
  });

  it('names All files when a root batch finishes while a folder is open', async () => {
    renderManager();
    await openFolder('Brand assets');
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));

    completeUpload([{ id: 'f1', folderId: null }]);

    expect(await screen.findByText('Files uploaded to "All files"')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
  });

  it('only names destinations outside the open folder in a mixed batch', async () => {
    await startInBrandAssetsThenLeave();

    completeUpload([{ id: 'f1', folderId: 'd1' }, { id: 'f2', folderId: null }]);

    expect(await screen.findByText('Files uploaded to "Brand assets"')).toBeTruthy();
    expect(screen.queryByText('Files uploaded to "All files"')).toBeNull();
  });

  it('keeps earlier destinations when another batch finishes', async () => {
    await startInBrandAssetsThenLeave();

    completeUpload([{ id: 'f1', folderId: 'd1' }]);
    await screen.findByText('Files uploaded to "Brand assets"');

    completeUpload([{ id: 'f1', folderId: 'deleted-folder' }]);

    expect(await screen.findByText('Files uploaded to another folder')).toBeTruthy();
    expect(screen.getByText('Files uploaded to "Brand assets"')).toBeTruthy();
  });

  it('ignores rows that were refused before they were saved', async () => {
    await startInBrandAssetsThenLeave();

    completeUpload([{ folderId: 'd1' }, { folderId: null }]);

    expect(screen.queryByText('Upload complete')).toBeNull();
  });

  it('falls back to a generic destination when the folder is unknown', async () => {
    await startInBrandAssetsThenLeave();

    completeUpload([{ id: 'f1', folderId: 'deleted-folder' }]);

    expect(await screen.findByText('Files uploaded to another folder')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open folder' })).toBeNull();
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

describe('FileManager bulk move result races', () => {
  it('leaves the new folder empty when a late partial result arrives after navigating', async () => {
    const twoFiles = [
      { ...FILES[0], id: 'f1', name: 'f1.png', originalName: 'alpha.png' },
      { ...FILES[0], id: 'f2', name: 'f2.png', originalName: 'beta.png' },
    ];
    let resolveMove: (value: any) => void = () => {};
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/files/folders')) {
        return Promise.resolve({ ok: true, json: async () => FOLDERS });
      }
      if (url === '/files/bulk/move') {
        return new Promise((resolve) => {
          resolveMove = resolve;
        });
      }
      if (url.includes('folderId=d1')) {
        return Promise.resolve({ ok: true, json: async () => ({ results: [], pages: 1 }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ results: twoFiles, pages: 1 }) });
    });
    renderManager();
    await waitFor(() => expect(screen.getByText('alpha.png')).toBeTruthy());

    fireEvent.click(screen.getByText('alpha.png').closest('[role="button"]')!);
    fireEvent.click(screen.getByText('beta.png').closest('[role="button"]')!);
    await waitFor(() => expect(screen.getByText('2 selected')).toBeTruthy());

    fireEvent.click(screen.getByText('Move to Folder'));
    const dialog = screen.getByRole('button', { name: 'Close move dialog' });
    fireEvent.click(within(dialog).getByText('Brand assets'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));

    // The user dismisses the move dialog and opens another folder while the
    // request is still pending. Its late leftovers belong to the old folder.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(screen.getByLabelText('Open folder Brand assets'));
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));

    resolveMove({ ok: true, json: async () => ({ count: 1, failedIds: ['f2'] }) });

    // Wait for the late result to be applied before asserting the new folder
    // stayed unselected.
    await waitFor(() =>
      expect(toasterShow).toHaveBeenCalledWith(
        '1 of 2 files moved; 1 stayed in place',
        'warning'
      )
    );
    await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull());
    expect(screen.queryByText('2 selected')).toBeNull();
    expect(screen.queryByText('alpha.png')).toBeNull();
  });
});

describe('FileManager upload completion notice', () => {
  it('records a persistent notice naming the destination folder after completing', async () => {
    renderManager();
    await screen.findByTestId('uploader');

    act(() => uploaderPropsRef.current.onUploadComplete([{ id: 'uploaded-1', folderId: 'd1' }]));

    await waitFor(() => {
      expect(
        mockFetch.mock.calls.some(
          ([url]) => url === '/notifications/upload-complete'
        )
      ).toBe(true);
    });
    const call = mockFetch.mock.calls.find(
      ([url]) => url === '/notifications/upload-complete'
    );
    expect(call?.[1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse(call?.[1].body)).toEqual({
      destinations: [{ folderId: 'd1', fileCount: 1 }],
    });
  });
});

describe('FileManager folder requests from a host', () => {
  const manager = (props: Record<string, unknown> = {}) => (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <FileManager standalone {...props} />
    </SWRConfig>
  );

  it('opens a folder a host asks for, e.g. from an upload receipt', async () => {
    const { rerender } = render(manager());
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    rerender(manager({ folderRequest: { folderId: 'd1', nonce: 1 } }));

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));
    expect(screen.queryByText(/^Files uploaded to/)).toBeNull();
  });

  it('does not let an unchanged request override later navigation', async () => {
    const request = { folderId: 'd1', nonce: 1 };
    const { rerender } = render(manager());
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());

    rerender(manager({ folderRequest: request }));
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));

    // A re-render with the same request must not drag the user back.
    fireEvent.click(screen.getAllByLabelText(/^Open folder /)[0]);
    rerender(manager({ folderRequest: request }));

    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1a'));
  });

  it('tells its host a request is spent so a remount starts at the root', async () => {
    // The media picker unmounts the manager when another tab is shown; its
    // handled nonce is instance state, so the request must not outlive it.
    const Host = () => {
      const [request, setRequest] = React.useState<{
        folderId: string | null;
        nonce: number;
      } | null>({ folderId: 'd1', nonce: 1 });
      const [generation, setGeneration] = React.useState(0);
      return (
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <button
            data-testid="remount"
            onClick={() => setGeneration((value) => value + 1)}
          />
          <FileManager
            key={generation}
            standalone
            folderRequest={request}
            onFolderRequestHandled={(nonce) =>
              setRequest((current) =>
                current?.nonce === nonce ? null : current
              )
            }
          />
        </SWRConfig>
      );
    };

    render(<Host />);
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=d1'));
    await waitFor(() => expect(screen.queryByLabelText('Open folder Brand assets')).toBeNull());

    fireEvent.click(screen.getByTestId('remount'));

    // The spent request was dropped, so the fresh manager opens at All files.
    await waitFor(() => expect(screen.getByLabelText('Open folder Brand assets')).toBeTruthy());
    await waitFor(() => expect(lastFilesQuery()).toContain('folderId=null'));
  });
});
