'use client';

import React, { FC, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useDebounce } from 'use-debounce';
import { FolderTree } from '@postmill-ai/frontend/components/files/folder-tree';
import { FileGrid } from '@postmill-ai/frontend/components/files/file-grid';
import { FileList } from '@postmill-ai/frontend/components/files/file-list';
import { FileDetailsPanel } from '@postmill-ai/frontend/components/files/file-details-panel';
import { FilePreviewModal } from '@postmill-ai/frontend/components/files/file-preview-modal';
import { BulkToolbar } from '@postmill-ai/frontend/components/files/bulk-toolbar';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { FileUploader, type FileUploaderHandle, type UploadedFile } from '@postmill-ai/frontend/components/files/file-uploader';
import type { UploadFailure } from '@postmill-ai/frontend/components/files/new.uploader';
import { useUploadCompletionNotice } from '@postmill-ai/frontend/components/files/use-upload-completion-notice';
import { CheckmarkIcon, CloseIcon } from '@postmill-ai/frontend/components/ui/icons';
import Spinner, { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { TrashComponent } from '@postmill-ai/frontend/components/files/trash.component';
import clsx from 'clsx';
import { PageHeader } from '@postmill-ai/frontend/components/ui/page-header';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { ancestorsOf, childrenOf, findFolder, folderPathSegments, resolveFolderPath, useFolderDelete, useFolderDropTarget, type FolderItem } from '@postmill-ai/frontend/components/files/folder.utils';
import { FolderBreadcrumb } from '@postmill-ai/frontend/components/files/folder-breadcrumb';
import { ContextMenu, type ContextMenuItem } from '@postmill-ai/frontend/components/ui/context-menu';
import { useContextMenu } from '@postmill-ai/frontend/components/ui/use-context-menu';
import { RenameDialog } from '@postmill-ai/frontend/components/files/rename-dialog';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { getFilePresentation } from './file-presentation';
import { useOpenFileInDesigner } from './use-open-file-in-designer';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { EmptyStateAction } from '@postmill-ai/frontend/components/ui/empty-state-action';
import { FilterIcon, MediaIcon, TrashIcon } from '@postmill-ai/frontend/components/ui/icons';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';

type ViewMode = 'grid' | 'list';

/** The library's own route — the base every synced folder path hangs off. */
const FILES_ROUTE = '/files';

// One control for field + direction: the pair is what a user actually picks
// ("newest first"), and two selects would only make them assemble it. The list
// view's column headers set the same two pieces of state.
const SORT_OPTIONS: { field: string; order: string; key: string; label: string }[] = [
  { field: 'createdAt', order: 'desc', key: 'newest_first', label: 'Newest first' },
  { field: 'createdAt', order: 'asc', key: 'oldest_first', label: 'Oldest first' },
  { field: 'name', order: 'asc', key: 'name_a_z', label: 'Name A–Z' },
  { field: 'name', order: 'desc', key: 'name_z_a', label: 'Name Z–A' },
  { field: 'size', order: 'desc', key: 'largest_first', label: 'Largest first' },
  { field: 'size', order: 'asc', key: 'smallest_first', label: 'Smallest first' },
  { field: 'type', order: 'asc', key: 'type', label: 'Type' },
  { field: 'lastUsedAt', order: 'desc', key: 'recently_used', label: 'Recently used' },
  { field: 'usageCount', order: 'desc', key: 'most_used', label: 'Most used' },
];

const TYPE_TABS = [
  { value: '', key: 'all', label: 'All' },
  { value: 'image', key: 'photos', label: 'Photos' },
  { value: 'video', key: 'videos', label: 'Videos' },
  { value: 'document', key: 'documents', label: 'Documents' },
  { value: 'audio', key: 'audio', label: 'Audio' },
];

const GridIcon: FC<{ className?: string }> = ({ className }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className={className}>
    <rect x="1" y="1" width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.5" />
    <rect x="9.5" y="1" width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.5" />
    <rect x="1" y="9.5" width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.5" />
    <rect x="9.5" y="9.5" width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

const FolderIcon: FC = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  </svg>
);

const ListViewIcon: FC<{ className?: string }> = ({ className }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className={className}>
    <rect x="1" y="1" width="14" height="3.5" rx="1" stroke="currentColor" strokeWidth="1.5" />
    <rect x="1" y="6.25" width="14" height="3.5" rx="1" stroke="currentColor" strokeWidth="1.5" />
    <rect x="1" y="11.5" width="14" height="3.5" rx="1" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

export type FileItem = {
  id: string;
  name: string;
  originalName: string | null;
  path: string;
  thumbnail: string | null;
  alt: string | null;
  thumbnailTimestamp: number | null;
  fileSize: number;
  type: string;
  tags: string | null;
  description: string | null;
  folderId: string | null;
  createdAt: string;
  /**
   * Server-maintained extras; `dimensions` (intrinsic pixels, images only,
   * local storage only) lets pickers place an image without probing it.
   * Legacy/provider rows may carry top-level `width` and `height` instead.
   */
  metadata?: {
    dimensions?: { width?: number; height?: number };
    width?: number;
    height?: number;
    mimeType?: string;
    mime?: string;
    source?: string;
    kind?: 'design' | 'template';
    designId?: string;
    templateId?: string;
    mode?: 'image' | 'video';
    durationMs?: number;
  } | null;
  folder?: { id: string; name: string } | null;
};

/**
 * A request to open a folder from outside the manager — a host acknowledging
 * an upload receipt, for example. The nonce lets an identical request (the
 * same folder twice) still act instead of looking unchanged.
 */
export type FolderRequest = { folderId: string | null; nonce: number };

const SIDEBAR_STORAGE_KEY = 'files:sidebar';

const readStoredSidebar = () => {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) !== 'collapsed';
  } catch {
    return true;
  }
};

// Other tabs are the only external writer; `storage` is enough to stay in sync.
const subscribeToStorage = (onChange: () => void) => {
  window.addEventListener('storage', onChange);
  return () => window.removeEventListener('storage', onChange);
};

export const FileManager: FC<{
  standalone?: boolean;
  onSelect?: (items: FileItem[]) => void;
  onFileDragStart?: (file: FileItem, event: React.DragEvent) => void;
  onFolderChange?: (
    folderId: string | null,
    folderName: string | null,
    folderHref: string
  ) => void;
  refreshKey?: number | string;
  /**
   * `inline` keeps the 240px folder column beside the grid (the /files page);
   * `drawer` drops it entirely and reaches folders through the overlay drawer.
   * Modal hosts must use `drawer`: the inline column is gated on `lg:` — a
   * *viewport* query — so inside a 720px dialog it would still render on any
   * desktop and leave ~440px for the browse area.
   */
  sidebarMode?: 'inline' | 'drawer';
  /**
   * Pin the type filter and hide its control.
   *
   * For a host that has already decided what it can accept — a picker opened as
   * "insert a video" — offering an All-types escape hatch only lets you choose a
   * file the caller must then reject.
   */
  lockedType?: 'image' | 'video' | 'audio' | 'document';
  /**
   * Mirror the open folder into the address bar as `/files/<name>/<name>`, and
   * follow the URL back on deep links and browser Back. Opt-in: only the /files
   * page owns that route — a picker modal must never rewrite the location.
   */
  urlSync?: boolean;
  /**
   * Ask the manager to open a folder from outside (e.g. a media-picker upload
   * receipt). `undefined` leaves navigation entirely with the manager.
   */
  folderRequest?: FolderRequest | null;
  /**
   * Called once a `folderRequest` has been applied. The manager keeps the
   * handled nonce in instance state, so a host that leaves the request in
   * place after the manager unmounts (the media picker unmounts it on a stock
   * tab) would replay it on the next mount. Clearing it here keeps a remount
   * at the root instead of dragging the user back to the old folder.
   */
  onFolderRequestHandled?: (nonce: number) => void;
  /**
   * The fetched folder tree, for a host that needs to name a folder it only
   * knows by id (e.g. the media picker's upload receipt) without a second
   * `/files/folders` request.
   */
  onFoldersLoaded?: (folders: FolderItem[]) => void;
}> = ({
  standalone,
  onSelect,
  onFileDragStart,
  onFolderChange,
  refreshKey,
  sidebarMode,
  lockedType,
  urlSync,
  folderRequest,
  onFolderRequestHandled,
  onFoldersLoaded,
}) => {
  const fetch = useFetch();
  const t = useT();
  const toaster = useToaster();
  const permissions = usePermissions();
  const canCreateMedia = !permissions.isResolved || permissions.hasPermission('media', 'create');
  const canUpdateMedia = !permissions.isResolved || permissions.hasPermission('media', 'update');
  const canDeleteMedia = !permissions.isResolved || permissions.hasPermission('media', 'delete');
  const modals = useModals();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const mediaDirectory = useMediaDirectory();
  const { openFile: openFileInDesigner, pendingFileId: designerPendingFileId } = useOpenFileInDesigner();
  const [page, setPage] = useState(0);
  const uploaderRef = useRef<FileUploaderHandle>(null);
  const [search, setSearch] = useState('');
  const [debouncedSearch] = useDebounce(search, 300);
  // Only a host without `urlSync` keeps the open folder in state; with it, the
  // URL is the one source of truth (see `selectedFolderId` below).
  const [manualFolderId, setManualFolderId] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<FileItem[]>([]);
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [sortField, setSortField] = useState('createdAt');
  const [sortOrder, setSortOrder] = useState('desc');
  const [filterType, setFilterType] = useState(lockedType || '');
  const [filterTag, setFilterTag] = useState('');
  const [detailsFile, setDetailsFile] = useState<FileItem | null>(null);
  const [showTrash, setShowTrash] = useState(false);
  const [folderDrawerOpen, setFolderDrawerOpen] = useState(false);
  // A `?highlight=<fileId>` deep link (agent job cards, post results) names one
  // file to reveal. The lookup resolves the id to `{ id, folderId }`; the tile
  // is selected and scrolled to once that folder's listing has painted.
  const [highlightTarget, setHighlightTarget] = useState<{
    id: string;
    folderId: string | null;
  } | null>(null);
  const [highlightedFileId, setHighlightedFileId] = useState<string | null>(null);
  // The revealed file's server pin is kept in the listing while the user stays
  // on the same view, so a revalidation can't drop a file that sorts onto a
  // later page. Any sort/filter/search/page/folder change clears it.
  const [pinnedHighlightId, setPinnedHighlightId] = useState<string | null>(null);
  const [consumedHighlightParam, setConsumedHighlightParam] = useState<string | null>(null);
  const browseRef = useRef<HTMLDivElement | null>(null);
  const resolvedHighlightRef = useRef<string | null>(null);
  const scrolledHighlightRef = useRef<string | null>(null);
  // Where the last completed upload actually landed, when that was not the
  // folder on screen. Kept after the batch finishes so the notice stays put
  // while the user keeps browsing; only an explicit dismiss clears it.
  const [uploadNotice, setUploadNotice] = useState<{
    destinations: { folderId: string | null }[];
  } | null>(null);
  // `undefined` until the stored preference is read. The component is
  // server-rendered, so reading localStorage in the useState initializer would
  // be a hydration mismatch; `useSyncExternalStore` gives the server/first-paint
  // value and the client value without a setState-in-effect cascade.
  const storedSidebar = useSyncExternalStore(
    subscribeToStorage,
    readStoredSidebar,
    () => true
  );
  const [sidebarOverride, setSidebarOverride] = useState<boolean | null>(null);
  const sidebarOpen = sidebarOverride ?? storedSidebar;

  const resolvedSidebarMode = sidebarMode ?? (standalone ? 'inline' : 'drawer');
  const inlineSidebar = resolvedSidebarMode === 'inline';

  const toggleSidebar = useCallback(() => {
    const next = !sidebarOpen;
    setSidebarOverride(next);
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? 'expanded' : 'collapsed');
    } catch {
      // Storage can be unavailable (private mode, blocked cookies) — the
      // preference simply won't persist.
    }
  }, [sidebarOpen]);

  const setSearchAndReset = useCallback((value: string) => {
    setSearch(value);
    setPage(0);
    setPinnedHighlightId(null);
  }, []);

  const setFilterTypeAndReset = useCallback((value: string) => {
    // Clicking the already-active type tab is a no-op: keep the view (and the
    // highlighted file's pin) exactly as it was.
    if (value === filterType) return;
    setFilterType(value);
    setPage(0);
    setPinnedHighlightId(null);
  }, [filterType]);

  // Reordering the whole result set invalidates the page you were on — page 3
  // of "newest first" holds nothing in common with page 3 of "name A–Z".
  const setSortAndReset = useCallback((field: string, order: string) => {
    setSortField(field);
    setSortOrder(order);
    setPage(0);
    setPinnedHighlightId(null);
  }, []);

  const goToPage = useCallback((nextPage: number) => {
    // Clicking the active page number must not drop the highlighted file's pin.
    if (nextPage === page) return;
    setPage(nextPage);
    setPinnedHighlightId(null);
  }, [page]);

  const { data: foldersData, mutate: mutateFolders } = useSWR(
    'files-folders',
    async () => (await fetch('/files/folders')).json()
  );

  // '/files/Brand%20assets/Logos' → ['Brand assets', 'Logos']
  const urlSegments = useMemo(
    () =>
      urlSync && pathname?.startsWith(FILES_ROUTE)
        ? pathname
            .slice(FILES_ROUTE.length)
            .split('/')
            .filter(Boolean)
            .map(decodeURIComponent)
        : [],
    [urlSync, pathname]
  );

  // Media tools that only know the folder id link to `/files?folderId=<id>`
  // (KAN-1824). Accept that form when there is no path, but the path stays the
  // canonical URL — the effect below rewrites the query away once the tree can
  // resolve it.
  const queryFolderId =
    urlSync && !urlSegments.length ? searchParams?.get('folderId') : null;

  // With `urlSync` the open folder is read straight out of the address bar,
  // which makes deep links and browser Back/Forward work with no state to keep
  // in step. Only the tree can map a path of folder *names* to an id, so until
  // it has loaded the answer is the root.
  const selectedFolderId = urlSync
    ? foldersData
      ? resolveFolderPath(foldersData, urlSegments) ??
        (queryFolderId ? findFolder(foldersData, queryFolderId)?.id ?? null : null)
      : null
    : manualFolderId;

  // The full path labels an upload destination after its page/picker is gone.
  // `null` means All Files; the href mirrors the /files URL shape.
  const selectedFolderPath = useMemo(
    () => ancestorsOf(foldersData || [], selectedFolderId),
    [foldersData, selectedFolderId]
  );
  const selectedFolderName = selectedFolderPath.length
    ? selectedFolderPath.map((folder) => folder.name).join(' / ')
    : null;
  const selectedFolderHref = selectedFolderPath.length
    ? `${FILES_ROUTE}/${folderPathSegments(foldersData || [], selectedFolderId)
        .map((segment) => encodeURIComponent(segment))
        .join('/')}`
    : FILES_ROUTE;

  // Upload callbacks can outlive the render that created them: the empty-state
  // uploader unmounts when the folder changes, so its completion handler must
  // compare against the folder that is open now, not the one it mounted under.
  // The folder tree is read through a ref too so a partial-batch warning can
  // name the destination even after the tree is revalidated.
  const selectedFolderIdRef = useRef(selectedFolderId);
  const foldersDataRef = useRef(foldersData);
  useEffect(() => {
    selectedFolderIdRef.current = selectedFolderId;
    foldersDataRef.current = foldersData;
  }, [selectedFolderId, foldersData]);

  // Whichever way the folder changed — a click, a deep link, Back — the browse
  // state it belonged to is stale. Adjusting during render (rather than in an
  // effect) keeps the request that follows from ever using the old page.
  const [lastFolderId, setLastFolderId] = useState(selectedFolderId);
  if (lastFolderId !== selectedFolderId) {
    setLastFolderId(selectedFolderId);
    setSelectedFiles([]);
    setDetailsFile(null);
    setPage(0);
    setPinnedHighlightId(null);
  }

  useEffect(() => {
    onFolderChange?.(selectedFolderId, selectedFolderName, selectedFolderHref);
  }, [selectedFolderId, selectedFolderName, selectedFolderHref, onFolderChange]);

  useEffect(() => {
    if (Array.isArray(foldersData)) onFoldersLoaded?.(foldersData);
  }, [foldersData, onFoldersLoaded]);

  // A path that no longer resolves — the folder was renamed or deleted — shows
  // the root, so don't leave the dead path in the address bar.
  useEffect(() => {
    if (!urlSync || !foldersData || !urlSegments.length) return;
    if (resolveFolderPath(foldersData, urlSegments) === null) {
      router.replace(FILES_ROUTE, { scroll: false });
    }
  }, [urlSync, foldersData, urlSegments, router]);

  // A `?folderId=` link is accepted for callers that only know the id, then
  // replaced by the equivalent path — or by the root when the folder is gone.
  // `folderPathSegments` emits an id segment where sibling names are ambiguous,
  // so the canonical path still names this exact folder.
  useEffect(() => {
    if (!urlSync || !foldersData || urlSegments.length || !queryFolderId) return;
    if (!findFolder(foldersData, queryFolderId)) {
      router.replace(FILES_ROUTE, { scroll: false });
      return;
    }
    const segments = folderPathSegments(foldersData, queryFolderId).map(encodeURIComponent);
    router.replace(
      segments.length ? `${FILES_ROUTE}/${segments.join('/')}` : FILES_ROUTE,
      { scroll: false }
    );
  }, [urlSync, foldersData, urlSegments, queryFolderId, router]);

  // Only the /files page owns the address bar; a picker host must ignore the
  // parameter (and a bare `?highlight=` from a job without a file is not a link).
  const highlightParam = urlSync ? searchParams?.get('highlight') || null : null;
  const pendingHighlightParam =
    highlightParam && highlightParam !== consumedHighlightParam ? highlightParam : null;

  // The listing asks the server to pin the highlighted artifact onto page 1
  // until the user leaves this view (changes sort, filter, search, page or
  // folder). Keeping the pin after the reveal prevents a revalidation from
  // dropping a file that sorts onto a later page. The resolved target survives
  // the canonical folder navigation (which drops the query) until the reveal
  // completes; a same-folder deep link keeps the query, so the resolved
  // parameter is consumed explicitly.
  const highlightId =
    highlightTarget?.id ?? pendingHighlightParam ?? pinnedHighlightId;

  const params = new URLSearchParams({ page: String(page + 1) });
  if (debouncedSearch.trim()) params.set('search', debouncedSearch.trim());
  if (selectedFolderId) params.set('folderId', selectedFolderId);
  else params.set('folderId', 'null');
  if (filterType) params.set('type', filterType);
  if (filterTag) params.set('tag', filterTag);
  if (sortField) params.set('sort', sortField);
  if (sortOrder) params.set('order', sortOrder);
  if (highlightId) params.set('highlight', highlightId);
  params.set('limit', '24');

  const { data, mutate, isLoading, isValidating } = useSWR(
    `files-${page}-${debouncedSearch}-${selectedFolderId || 'root'}-${filterType}-${filterTag}-${sortField}-${sortOrder}-${refreshKey ?? 0}-${highlightId || ''}`,
    async () => (await fetch(`/files?${params.toString()}`)).json(),
    // Keep the previous folder's grid on screen while the next one loads —
    // blanking to a full-area spinner on every folder click made navigation
    // feel broken. `isLoading && !data` below is what keeps the first load
    // on the spinner.
    { keepPreviousData: true }
  );

  // Reveal a `?highlight=` file once its own folder's listing is on screen:
  // adjust state during render (the same pattern as the folder-change reset
  // above) so the selection lands before paint. Match on `folderId` too, so
  // keepPreviousData's stale rows can't satisfy the reveal, and leave the target
  // armed when the file is on a later page or filtered out.
  if (highlightTarget && selectedFolderId === highlightTarget.folderId) {
    const file = (data?.results || []).find(
      (item: FileItem) => item.id === highlightTarget.id
    );
    if (file && (file.folderId ?? null) === highlightTarget.folderId) {
      setHighlightTarget(null);
      if (highlightParam) setConsumedHighlightParam(highlightParam);
      setPinnedHighlightId(file.id);
      setSelectedFiles(prev =>
        prev.some((item) => item.id === file.id) ? prev : [...prev, file]
      );
      setHighlightedFileId(file.id);
    }
  }

  const toggleFileSelection = useCallback((file: FileItem) => {
    setSelectedFiles(prev => {
      const exists = prev.find(f => f.id === file.id);
      if (exists) return prev.filter(f => f.id !== file.id);
      return [...prev, file];
    });
  }, []);

  const clearSelection = useCallback(() => setSelectedFiles([]), []);

  // Open a file in a preview modal (with "Open in Designer"); the modal's
  // Details button reopens the side panel for renaming/tagging/deleting.
  const handleFileClick = useCallback(
    (file: FileItem) => {
      modals.openModal({
        title: '',
        closeOnClickOutside: true,
        closeOnEscape: true,
        withCloseButton: true,
        classNames: { modal: 'w-[100%] max-w-[min(820px,calc(100vw-24px))] text-textColor' },
        children: (
          <FilePreviewModal
            file={file}
            onDetails={setDetailsFile}
            onRefresh={() => {
              mutate();
              mutateFolders();
            }}
          />
        ),
        size: '80%',
      });
    },
    [modals, mutate, mutateFolders]
  );

  // Keep the latest preview handler without making it an effect dependency:
  // `useModals()` returns a fresh object every render, so `handleFileClick`
  // changes identity constantly and would tear down an in-flight lookup (and
  // set its `cancelled` flag) on any ordinary re-render before the response
  // could open the preview.
  const handleFileClickRef = useRef(handleFileClick);
  useEffect(() => {
    handleFileClickRef.current = handleFileClick;
  }, [handleFileClick]);

  // `/files?fileId=<id>` is a deep link to one file (notifications about a
  // generated image link here). The id may not be on the current page of the
  // grid, so resolve it directly and open its preview. Strip the param once
  // handled so closing the preview and refreshing does not reopen it.
  const requestedFileId = urlSync ? searchParams?.get('fileId') : null;
  const handledFileId = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedFileId) {
      // Reset once the param has been consumed so clicking the same link again
      // (the page stays mounted on /files) opens the preview again.
      handledFileId.current = null;
      return;
    }
    if (handledFileId.current === requestedFileId) return;
    handledFileId.current = requestedFileId;
    let cancelled = false;
    const clearRequestedFileId = () => {
      if (typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      url.searchParams.delete('fileId');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    };
    fetch(`/files/by-ids?ids=${encodeURIComponent(requestedFileId)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`File lookup failed: ${res.status}`);
        return res.json();
      })
      .then(
        (body) => {
          if (cancelled) return;
          const file = body?.results?.[0];
          if (file) handleFileClickRef.current(file);
          // Consume the one-shot param only after a successful lookup
          // (including a valid empty result). Removing it earlier makes the
          // router drop `fileId` mid-flight, and the resulting re-render would
          // cancel the pending preview open.
          clearRequestedFileId();
        },
        () => {
          // Transient HTTP/network failure: keep the param and allow the
          // lookup to be retried (refresh or re-run) instead of losing the
          // one-shot deep link.
          if (!cancelled) handledFileId.current = null;
        }
      );
    return () => {
      cancelled = true;
    };
  }, [requestedFileId, fetch]);

  // With `urlSync` the navigation IS the state change: pushing the path makes
  // `selectedFolderId` above resolve to the new folder on the next render, and
  // Back gets to walk the same trail in reverse.
  const handleFolderSelect = useCallback(
    (folderId: string | null) => {
      if (!urlSync) {
        setManualFolderId(folderId);
        return;
      }
      const segments = folderPathSegments(foldersData || [], folderId).map(f =>
        encodeURIComponent(f)
      );
      window.history.pushState(
        null,
        '',
        segments.length ? `${FILES_ROUTE}/${segments.join('/')}` : FILES_ROUTE
      );
    },
    [urlSync, foldersData]
  );

  const refresh = useCallback(() => {
    mutate();
    mutateFolders();
  }, [mutate, mutateFolders]);

  // Resolve the id through the existing org-scoped lookup — a foreign, deleted
  // or unknown id simply returns nothing and leaves the library at its root.
  // Resolved once per parameter value: re-renders and SWR revalidations must not
  // re-issue the lookup or fight the user's later navigation.
  useEffect(() => {
    if (!urlSync || !highlightParam || !foldersData) return;
    if (resolvedHighlightRef.current === highlightParam) return;
    resolvedHighlightRef.current = highlightParam;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/files/by-ids?ids=${encodeURIComponent(highlightParam)}`
        );
        if (!res.ok) return;
        const body = await res.json();
        const file = body?.results?.[0];
        if (cancelled || !file?.id) return;
        const folderId = file.folderId ?? null;
        setHighlightTarget({ id: file.id, folderId });
        if (folderId !== selectedFolderId) {
          handleFolderSelect(folderId);
        }
      } catch {
        // A malformed id (or a dropped connection) must never block the page.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    urlSync,
    highlightParam,
    foldersData,
    selectedFolderId,
    handleFolderSelect,
    fetch,
  ]);

  // Bring the revealed tile into view (grid or list). Guarded so revalidations
  // don't yank the page back while the user is browsing.
  useEffect(() => {
    if (!highlightedFileId) return;
    if (scrolledHighlightRef.current === highlightedFileId) return;
    const tile = Array.from(
      browseRef.current?.querySelectorAll('[data-file-id]') ?? []
    ).find((node) => node.getAttribute('data-file-id') === highlightedFileId);
    if (!tile) return;
    scrolledHighlightRef.current = highlightedFileId;
    tile.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [highlightedFileId, data]);


  /**
   * A batch filed into the open folder is only on screen when the grid shows
   * that folder's full, first, newest-first listing. A search, a type or tag
   * filter, a later page and any other order all narrow or reorder the result
   * set, so a correctly filed row can still be outside the refreshed grid.
   */
  const notifyUploadComplete = useUploadCompletionNotice();

  const uploadRowsVisibleInGrid =
    !search.trim() &&
    !debouncedSearch.trim() &&
    !filterType &&
    !filterTag &&
    page === 0 &&
    sortField === 'createdAt' &&
    sortOrder === 'desc';
  // A host can point the browse area at a folder it already knows about — the
  // media picker acknowledging its upload receipt. Apply a non-URL-synced
  // request during render (the same pattern as the folder-reset above), so the
  // request is not a second render behind the click that made it.
  const [handledFolderRequestNonce, setHandledFolderRequestNonce] = useState<
    number | null
  >(null);
  if (
    !urlSync &&
    folderRequest &&
    folderRequest.nonce !== handledFolderRequestNonce
  ) {
    setHandledFolderRequestNonce(folderRequest.nonce);
    setManualFolderId(folderRequest.folderId);
  }

  // A request is spent once applied. Tell the host so it can drop it: the
  // handled nonce is instance state, and a remount (the media picker swaps the
  // manager out on a stock tab) would otherwise re-apply a request the host
  // still holds.
  const notifiedFolderRequestNonce = useRef<number | null>(null);
  useEffect(() => {
    if (
      handledFolderRequestNonce === null ||
      notifiedFolderRequestNonce.current === handledFolderRequestNonce
    ) {
      return;
    }
    notifiedFolderRequestNonce.current = handledFolderRequestNonce;
    onFolderRequestHandled?.(handledFolderRequestNonce);
  }, [handledFolderRequestNonce, onFolderRequestHandled]);

  // A URL-synced host navigates by pushing the path, which is a side effect
  // and belongs in an effect. The nonce guard keeps a repeat render inert.
  const handledUrlFolderRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!urlSync || !folderRequest) return;
    if (handledUrlFolderRequest.current === folderRequest.nonce) return;
    handledUrlFolderRequest.current = folderRequest.nonce;
    const segments = folderPathSegments(foldersData || [], folderRequest.folderId).map(
      (segment) => encodeURIComponent(segment)
    );
    window.history.pushState(
      null,
      '',
      segments.length ? `${FILES_ROUTE}/${segments.join('/')}` : FILES_ROUTE
    );
    onFolderRequestHandled?.(folderRequest.nonce);
  }, [urlSync, folderRequest, foldersData, onFolderRequestHandled]);

  /**
   * Uploads are filed into the folder that was open when each file was added.
   * A batch can finish after the browser has switched folders, so revalidating
   * the open folder alone would leave the destination invisible. The persistent
   * per-user notification names where the files landed from anywhere in the
   * app; keep the page-local notice for destinations outside the current view
   * until dismissed. When the server refused part of the batch, also surface one
   * combined warning with the destination and the refused file names.
   */
  const handleUploadComplete = useCallback(
    (files?: UploadedFile[], failures: UploadFailure[] = []) => {
      refresh();
      const savedFiles = (files ?? []).filter(
        (file): file is UploadedFile & { id: string } =>
          typeof file?.id === 'string' && file.id.length > 0
      );
      notifyUploadComplete(savedFiles);
      if (!savedFiles.length) {
        // Nothing was filed, so there is no destination to name. Keep the
        // per-file reasons the Transloadit save returned.
        for (const failure of failures) {
          toaster.show(failure.message, 'warning');
        }
        return;
      }

      const destinations = new Set<string | null>();
      for (const file of savedFiles) {
        const folderId = file.folderId ?? null;
        // The open folder's grid only proves the batch is visible when the
        // listing is unfiltered, unpaged and in the default order; otherwise
        // the row is hidden and the destination still needs the notice.
        if (folderId === selectedFolderIdRef.current && uploadRowsVisibleInGrid) continue;
        destinations.add(folderId);
      }
      if (destinations.size > 0) {
        setUploadNotice((previous) => {
          // Merge with any notice still on screen: auto-proceed can finish two
          // batches back to back, and the second must not erase the first
          // destination before the user has seen it.
          const merged = new Set(
            (previous?.destinations ?? []).map((destination) => destination.folderId)
          );
          for (const folderId of destinations) merged.add(folderId);
          return {
            destinations: [...merged].map((folderId) => ({ folderId })),
          };
        });
      }

      if (failures.length > 0) {
        // A partly refused batch needs both halves of the outcome in one
        // warning: a success notice alone would hide the refused files.
        const folderIds = new Set(savedFiles.map((file) => file.folderId ?? null));
        const multipleFolders = folderIds.size > 1;
        const [folderId] = [...folderIds];
        const folders = foldersDataRef.current || [];
        const trail =
          !multipleFolders && folderId ? ancestorsOf(folders, folderId) : [];
        const folderName = !multipleFolders
          ? folderId
            ? trail.map((entry) => entry.name).join(' / ') || null
            : t('all_files', 'All Files')
          : null;
        const destination = multipleFolders
          ? t('files_uploaded_to_multiple_folders', 'Files uploaded to multiple folders')
          : folderName
            ? t('files_uploaded_to_folder', 'Files uploaded to "{{folder}}"', {
                folder: folderName,
                interpolation: { escapeValue: false },
              })
            : t('files_uploaded_to_other_folder', 'Files uploaded to another folder');
        const failedNames = failures
          .map((failure) => failure.name)
          .filter(Boolean)
          .join(', ');
        const movedAway =
          !multipleFolders && folderId !== selectedFolderIdRef.current;
        const path =
          !multipleFolders && folderId
            ? folderPathSegments(folders, folderId).map((segment) =>
                encodeURIComponent(segment)
              )
            : [];
        const href = multipleFolders
          ? undefined
          : folderId
            ? path.length
              ? `${FILES_ROUTE}/${path.join('/')}`
              : undefined
            : FILES_ROUTE;
        const actionLabel =
          movedAway && href ? t('open_folder', 'Open folder') : undefined;
        toaster.show(
          t(
            'files_uploaded_with_failed_files',
            '{{destination}}; could not save {{files}}',
            {
              destination,
              files: failedNames || t('file', 'File'),
              interpolation: { escapeValue: false },
            }
          ),
          'warning',
          movedAway ? href : undefined,
          actionLabel
        );
      }
    },
    [refresh, t, toaster, uploadRowsVisibleInGrid, notifyUploadComplete]
  );

  /**
   * Opening the destination has to actually reveal the batch: the narrowing
   * that hid it (search, type/tag filter, later page, other order) would still
   * apply after navigating, so the folder would look empty of the upload.
   * Widen the listing back to its full newest-first first page.
   */
  const openUploadDestination = useCallback(
    (folderId: string | null) => {
      setSearch('');
      setFilterType(lockedType || '');
      setFilterTag('');
      setSortField('createdAt');
      setSortOrder('desc');
      setPage(0);
      setPinnedHighlightId(null);
      handleFolderSelect(folderId);
      setUploadNotice(null);
    },
    [handleFolderSelect, lockedType]
  );

  // Names are resolved on render, not when the batch completes: the folder tree
  // may still be revalidating, and a rename should show up in a live notice.
  const uploadNoticeDestinations = (uploadNotice?.destinations ?? []).map(
    (destination) => {
      const trail = destination.folderId
        ? ancestorsOf(foldersData || [], destination.folderId)
        : [];
      const name = destination.folderId
        ? trail.map((folder) => folder.name).join(' / ') || null
        : t('all_files', 'All Files');
      return { ...destination, name };
    }
  );

  const moveFileToFolder = useCallback(
    async (fileId: string, folderId: string | null) => {
      const res = await fetch(`/files/${fileId}/move`, {
        method: 'PUT',
        body: JSON.stringify({ folderId }),
      });
      if (!res.ok) {
        toaster.show(await readErrorMessage(res, t('failed_to_move_file', 'Failed to move file')), 'warning');
        return;
      }
      toaster.show(t('file_moved_successfully', 'File moved successfully'), 'success');
      refresh();
    },
    [fetch, refresh, toaster, t]
  );

  const { dropProps: folderDropProps, isOver: isFolderOver } =
    useFolderDropTarget(moveFileToFolder);

  // Subfolders of the current folder, derived from the tree the sidebar already
  // fetched. Hidden whenever the file list is filtered or paged, since folders
  // aren't part of that result set and showing them would misrepresent it.
  const foldersFiltered =
    !!debouncedSearch.trim() ||
    (!!filterType && filterType !== lockedType) ||
    !!filterTag ||
    page > 0;
  const visibleFolders = foldersFiltered
    ? []
    : childrenOf(foldersData || [], selectedFolderId);
  const hasActiveFilters = Boolean(
    debouncedSearch.trim() ||
    (filterType && filterType !== lockedType) ||
    filterTag
  );
  const clearFilters = useCallback(() => {
    setSearchAndReset('');
    setFilterTypeAndReset(lockedType || '');
    setFilterTag('');
    setPage(0);
    setPinnedHighlightId(null);
  }, [lockedType, setFilterTypeAndReset, setSearchAndReset]);

  // ── Context menus (right-click on desktop, long-press on touch) ──────────
  const fileMenu = useContextMenu<FileItem>();
  const folderMenu = useContextMenu<FolderItem>();

  const openRenameDialog = useCallback(
    (initialName: string, label: string, onSubmit: (name: string) => void) => {
      modals.openModal({
        title: label,
        closeOnClickOutside: true,
        closeOnEscape: true,
        withCloseButton: true,
        center: true,
        children: (close) => (
          <RenameDialog
            initialName={initialName}
            label={label}
            onSubmit={onSubmit}
            onClose={close}
          />
        ),
      });
    },
    [modals]
  );

  const renameFile = useCallback(
    (file: FileItem) =>
      openRenameDialog(
        file.originalName || file.name,
        t('rename_file', 'Rename file'),
        async (name) => {
          const res = await fetch(`/files/${file.id}/rename`, {
            method: 'PUT',
            body: JSON.stringify({ name }),
          });
          if (!res.ok) {
            toaster.show(t('failed_to_rename_file', 'Failed to rename file'), 'warning');
            return;
          }
          refresh();
        }
      ),
    [openRenameDialog, fetch, refresh, toaster, t]
  );

  const renameFolder = useCallback(
    (folder: FolderItem) =>
      openRenameDialog(folder.name, t('rename_folder', 'Rename folder'), async (name) => {
        const res = await fetch(`/files/folders/${folder.id}`, {
          method: 'PUT',
          body: JSON.stringify({ name }),
        });
        if (!res.ok) {
          toaster.show(t('failed_to_rename_folder', 'Failed to rename folder'), 'warning');
          return;
        }
        refresh();
      }),
    [openRenameDialog, fetch, refresh, toaster, t]
  );

  const deleteFile = useCallback(
    async (file: FileItem) => {
      const res = await fetch(`/files/${file.id}/trash`, { method: 'POST' });
      if (!res.ok) {
        toaster.show(t('failed_to_delete_file', 'Failed to delete file'), 'warning');
        return;
      }
      toaster.show(t('file_moved_to_trash', 'File moved to trash'), 'success');
      if (detailsFile?.id === file.id) setDetailsFile(null);
      refresh();
    },
    [fetch, refresh, toaster, t, detailsFile]
  );

  // refresh() already revalidates files + folders, so the unfiled-contents
  // refetch the force path needs is covered without onContentsUnfiled.
  const deleteFolderById = useFolderDelete({
    selectedFolderId,
    onSelectFolder: handleFolderSelect,
    onRefresh: refresh,
  });

  const deleteFolder = useCallback(
    (folder: FolderItem) => deleteFolderById(folder.id),
    [deleteFolderById]
  );

  const fileMenuItems = useCallback(
    (file: FileItem): ContextMenuItem[] => [
      // Preview and Designer are suppressed in picker mode, where a click means
      // "choose this file" and navigating away would drop the selection.
      ...(!onSelect
        ? ([
            { label: t('preview', 'Preview'), onClick: () => handleFileClick(file) },
            ...(getFilePresentation(file).canOpenInDesigner
              ? [{
                  label: designerPendingFileId === file.id
                    ? t('opening_in_designer', 'Opening in Designer...')
                    : t('open_in_designer', 'Open in Designer'),
                  disabled: designerPendingFileId === file.id,
                  onClick: () => openFileInDesigner(file, fileMenu.close),
                }]
              : []),
            { label: t('details', 'Details'), onClick: () => setDetailsFile(file) },
            { divider: true },
          ] as ContextMenuItem[])
        : []),
      ...(canUpdateMedia
        ? [{ label: t('rename', 'Rename'), onClick: () => renameFile(file) }]
        : []),
      {
        label: t('download', 'Download'),
        onClick: () => window.open(mediaDirectory.set(file.path), '_blank'),
      },
      ...(!onSelect && canDeleteMedia
        ? ([
            { divider: true },
            { label: t('delete', 'Delete'), onClick: () => deleteFile(file), danger: true },
          ] as ContextMenuItem[])
        : []),
    ],
    [
      onSelect,
      canUpdateMedia,
      canDeleteMedia,
      t,
      handleFileClick,
      openFileInDesigner,
      designerPendingFileId,
      fileMenu.close,
      renameFile,
      deleteFile,
      mediaDirectory,
    ]
  );

  const folderMenuItems = useCallback(
    (folder: FolderItem): ContextMenuItem[] => [
      { label: t('open', 'Open'), onClick: () => handleFolderSelect(folder.id) },
      ...(canUpdateMedia
        ? [{ label: t('rename', 'Rename'), onClick: () => renameFolder(folder) }]
        : []),
      ...(canDeleteMedia
        ? ([
            { divider: true },
            { label: t('delete', 'Delete'), onClick: () => deleteFolder(folder), danger: true },
          ] as ContextMenuItem[])
        : []),
    ],
    [t, canUpdateMedia, canDeleteMedia, handleFolderSelect, renameFolder, deleteFolder]
  );

  const pages = data?.pages || 0;

  return (
    <div className="flex flex-1 h-full gap-[15px]">
      {/* Desktop sidebar — inline hosts only, and only while expanded.
          The app shell scrolls the document (`min-h-screen`), so there is no
          bounded ancestor for `h-full` to resolve against: the column is made
          sticky and `self-start` instead, which stops it stretching to the (very
          tall) grid row and keeps it in view while the page scrolls. The height
          bound itself lives on FolderTree — a percentage max-height would not
          resolve against a parent that only has a max-height. */}
      {inlineSidebar && sidebarOpen && (
        <div
          id="files-folder-sidebar"
          className="hidden lg:flex lg:flex-col self-start sticky top-[20px] min-h-0"
        >
          <FolderTree
            folders={foldersData || []}
            selectedFolderId={selectedFolderId}
            onSelectFolder={handleFolderSelect}
            onRefresh={mutateFolders}
            onFileMoved={refresh}
          />
        </div>
      )}

      {/* Folder drawer — the only folder surface in drawer mode, and the
          small-screen surface everywhere else. */}
      <div
        id="files-folder-drawer"
        aria-hidden={!folderDrawerOpen}
        // Without inert the closed drawer's buttons stay in the tab order.
        inert={!folderDrawerOpen}
        className={clsx(
          'fixed inset-0 z-210 flex justify-start',
          inlineSidebar && 'lg:hidden',
          !folderDrawerOpen && 'pointer-events-none'
        )}
      >
        <div
          role="button"
          tabIndex={folderDrawerOpen ? 0 : -1}
          aria-label={t('close_folder_drawer', 'Close folder drawer')}
          className={clsx(
            'absolute inset-0 bg-black/50 transition-opacity duration-200',
            folderDrawerOpen ? 'opacity-100' : 'opacity-0'
          )}
          onClick={() => setFolderDrawerOpen(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') {
              e.preventDefault();
              setFolderDrawerOpen(false);
            }
          }}
        />
        <div
          className={clsx(
            'relative h-full w-[280px] max-w-[85vw] bg-newBgColor border-e border-studioBorder shadow-2xl flex flex-col text-textColor',
            'transition-transform duration-300 ease-out will-change-transform',
            folderDrawerOpen ? 'translate-x-0' : '-translate-x-full rtl:translate-x-full'
          )}
        >
          <div className="h-[56px] shrink-0 flex items-center justify-between px-[16px] bg-studioBg border-b border-studioBorder">
            <div className="text-[16px] font-[600]">{t('folders', 'Folders')}</div>
            <button
              type="button"
              aria-label={t('close', 'Close')}
              onClick={() => setFolderDrawerOpen(false)}
              className="w-[32px] h-[32px] flex items-center justify-center rounded-[8px] text-newTableText hover:bg-[#2B5CD3]/15 hover:text-textColor transition-all"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                <path d="M1 1L13 13M13 1L1 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <div className="flex-1 overflow-hidden p-[12px]">
            <FolderTree
              folders={foldersData || []}
              selectedFolderId={selectedFolderId}
              onSelectFolder={(id) => {
                handleFolderSelect(id);
                setFolderDrawerOpen(false);
              }}
              onRefresh={mutateFolders}
              onFileMoved={refresh}
              drawerMode
            />
          </div>
        </div>
      </div>

      <div className="flex-1 flex flex-col min-w-0">
        {/* Page chrome belongs to the /files page, not to a picker. Embedded in
            the media picker this rendered a "File Library" heading and a second
            Upload button inside the dialog, on top of the picker's own header
            and drop zone. The app header already names the page "Files", so
            no title here either. */}
        {standalone && (
          <PageHeader
            description={t('manage_your_images_videos_and_files', 'Manage your images, videos, and files')}
            action={
              canCreateMedia ? (
                <FileUploader
                  ref={uploaderRef}
                  folderId={selectedFolderId}
                  folderName={selectedFolderName}
                  folderHref={selectedFolderHref}
                  onUploadComplete={handleUploadComplete}
                  variant="header"
                />
              ) : undefined
            }
          />
        )}

        {uploadNotice && uploadNoticeDestinations.length > 0 && (
          // Persistent by design: a toast is gone before a user who switched
          // folders notices it. This stays until dismissed or opened.
          <div
            role="status"
            className="mb-[15px] flex items-start gap-[10px] rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[12px]"
          >
            <span
              aria-hidden="true"
              className="flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-full bg-(--positive)/15 text-(--positive)"
            >
              <CheckmarkIcon className="h-[10px] w-[10px]" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-[500] text-textColor">
                {t('upload_complete', 'Upload complete')}
              </p>
              <ul className="mt-[2px] flex flex-col gap-[2px]">
                {uploadNoticeDestinations.map((destination) => (
                  <li
                    key={destination.folderId ?? 'root'}
                    className="flex flex-wrap items-center gap-x-[6px] gap-y-[2px] text-[13px] text-newTableText"
                  >
                    <span>
                      {destination.name
                        ? t(
                            'files_uploaded_to_folder',
                            'Files uploaded to "{{folder}}"',
                            {
                              folder: destination.name,
                              // The folder name is user content rendered as
                              // text, not markup; escaping would show
                              // apostrophes and ampersands as HTML entities.
                              interpolation: { escapeValue: false },
                            }
                          )
                        : t(
                            'files_uploaded_to_other_folder',
                            'Files uploaded to another folder'
                          )}
                    </span>
                    {destination.name && (
                      <button
                        type="button"
                        onClick={() => openUploadDestination(destination.folderId)}
                        className="text-btnPrimaryAccent hover:underline"
                      >
                        {t('open_folder', 'Open folder')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
            <button
              type="button"
              aria-label={t('dismiss_upload_notice', 'Dismiss upload notice')}
              onClick={() => setUploadNotice(null)}
              className="shrink-0 rounded-[6px] p-[4px] text-newTableText transition-colors hover:bg-boxHover hover:text-textColor"
            >
              <CloseIcon size={14} />
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-[12px] mb-[15px]">
          <div className="flex flex-1 items-center gap-[8px] min-w-0 mobile:flex-none mobile:w-full">
            <div className="flex-1 relative min-w-0">
              <input
                type="text"
                value={search}
                onChange={e => setSearchAndReset(e.target.value)}
                placeholder={t('search_files_by_name_tags', 'Search files by name, tags...')}
                className="w-full h-[44px] pl-[40px] pr-[14px] rounded-[8px] bg-newBgColorInner border border-newColColor text-[14px] outline-hidden focus:border-[#2B5CD3] text-textColor"
              />
              <svg
                className="absolute left-[12px] top-[50%] translate-y-[-50%] text-newTextColor/60"
                width="16" height="16" viewBox="0 0 16 16" fill="none"
              >
                <circle cx="6.5" cy="6.5" r="4.5" stroke="currentColor" strokeWidth="1.5" />
                <path d="M10 10L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </div>

            <select
              value={`${sortField}-${sortOrder}`}
              aria-label={t('sort_files', 'Sort files')}
              onChange={e => {
                const picked = SORT_OPTIONS.find(o => `${o.field}-${o.order}` === e.target.value);
                if (picked) setSortAndReset(picked.field, picked.order);
              }}
              className="h-[44px] px-[12px] rounded-[8px] bg-newBgColorInner border border-newColColor text-[13px] text-textColor outline-hidden focus:border-[#2B5CD3] shrink-0"
            >
              {SORT_OPTIONS.map(option => (
                <option key={`${option.field}-${option.order}`} value={`${option.field}-${option.order}`}>
                  {t(option.key, option.label)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-[8px] mobile:w-full mobile:justify-between">
            <div className="flex items-center gap-[8px] mobile:order-2">
              <button
                onClick={() => setViewMode('grid')}
                aria-label={t('grid_view', 'Grid view')}
                aria-pressed={viewMode === 'grid'}
                className={clsx('p-[10px] rounded-[8px] border transition-all', viewMode === 'grid'
                  ? 'border-[#2B5CD3] text-btnPrimaryAccent bg-[#2B5CD3]/10'
                  : 'border-newColColor text-textColor hover:bg-boxHover')}
              >
                <GridIcon />
              </button>
              <button
                onClick={() => setViewMode('list')}
                aria-label={t('list_view', 'List view')}
                aria-pressed={viewMode === 'list'}
                className={clsx('p-[10px] rounded-[8px] border transition-all', viewMode === 'list'
                  ? 'border-[#2B5CD3] text-btnPrimaryAccent bg-[#2B5CD3]/10'
                  : 'border-newColColor text-textColor hover:bg-boxHover')}
              >
                <ListViewIcon />
              </button>
            </div>

            <div className="flex items-center gap-[8px] mobile:order-1">
              {/* Two triggers rather than a JS media query: below lg (and in
                  drawer-mode hosts) folders live in the overlay drawer; at lg
                  and above an inline host collapses/expands the column. */}
              <button
                type="button"
                onClick={() => setFolderDrawerOpen(true)}
                aria-expanded={folderDrawerOpen}
                aria-controls="files-folder-drawer"
                className={clsx(
                  'px-[12px] h-[44px] rounded-[8px] border border-newColColor text-[13px] text-textColor hover:bg-boxHover transition-colors flex items-center gap-[6px]',
                  inlineSidebar && 'lg:hidden'
                )}
              >
                <FolderIcon />
                <span>{t('folders', 'Folders')}</span>
              </button>

              {inlineSidebar && (
                <button
                  type="button"
                  onClick={toggleSidebar}
                  aria-expanded={sidebarOpen}
                  aria-controls={
                    sidebarOpen ? 'files-folder-sidebar' : undefined
                  }
                  className={clsx(
                    'hidden lg:flex px-[12px] h-[44px] rounded-[8px] border text-[13px] transition-colors items-center gap-[6px]',
                    sidebarOpen
                      ? 'border-[#2B5CD3] text-btnPrimaryAccent bg-[#2B5CD3]/10'
                      : 'border-newColColor text-textColor hover:bg-boxHover'
                  )}
                >
                  <FolderIcon />
                  <span>
                    {sidebarOpen ? t('hide_folders', 'Hide folders') : t('show_folders', 'Show folders')}
                  </span>
                </button>
              )}

              {/* Emptying the bin is a library task, not a picking one. */}
              {standalone && (
                <button
                  onClick={() => setShowTrash(!showTrash)}
                  className="px-[12px] h-[44px] rounded-[8px] border border-newColColor text-[13px] text-textColor hover:bg-boxHover transition-colors flex items-center gap-[6px]"
                >
                  <TrashIcon size={16} aria-hidden="true" />
                  {t('trash', 'Trash')}
                </button>
              )}
            </div>
          </div>
        </div>

        {!lockedType && (
          <OverflowTabs
            items={TYPE_TABS.map((tab) => ({
              key: tab.value,
              label: t(tab.key, tab.label),
            }))}
            activeKey={filterType}
            onSelect={setFilterTypeAndReset}
            variant="pill"
            semantics="toolbar"
            ariaLabel={t('more_file_types', 'More file types')}
            listAriaLabel={t('filter_by_file_type', 'Filter by file type')}
            className="mb-[12px]"
          />
        )}

        <FolderBreadcrumb
          folders={foldersData || []}
          selectedFolderId={selectedFolderId}
          onSelect={handleFolderSelect}
        />

        <BulkToolbar
          selectedFiles={selectedFiles}
          folderId={selectedFolderId}
          onClearSelection={clearSelection}
          onSelectionChange={setSelectedFiles}
          onRefresh={refresh}
          foldersData={foldersData || []}
        />

        <div ref={browseRef} className="flex-1 relative min-h-0">
          {isLoading && !data ? (
            <LoadingComponent />
          ) : !data?.results?.length && !visibleFolders.length ? (
            <EmptyState
              icon={hasActiveFilters ? <FilterIcon /> : <MediaIcon />}
              title={hasActiveFilters
                ? t('files_no_filtered_results', 'No files match these filters')
                : t('this_folder_is_empty', 'This folder is empty')}
              description={hasActiveFilters
                ? t('empty_state_clear_filters_description', 'Clear the filters to see your content again.')
                : t('files_empty_description', 'Upload and reuse images, videos, audio and documents in your posts and designs.')}
              action={hasActiveFilters ? (
                <EmptyStateAction secondary onClick={clearFilters}>
                  {t('clear_filters', 'Clear filters')}
                </EmptyStateAction>
              ) : standalone && canCreateMedia ? (
                <EmptyStateAction onClick={() => uploaderRef.current?.open()}>
                  {t('upload_your_first_file', 'Upload your first file')}
                </EmptyStateAction>
              ) : undefined}
            />
          ) : viewMode === 'grid' ? (
            // keepPreviousData keeps the previous folder's tiles on screen
            // while the next folder loads — `isLoading` with data on screen
            // means exactly that stale set. Make those tiles inert so a fast
            // click can't land on a wrong-folder item. Folder tiles are not
            // covered: they already reflect the NEW folder.
            <FileGrid
              files={data?.results || []}
              filesInert={isLoading}
              selectedFiles={selectedFiles}
              onToggleSelect={toggleFileSelection}
              onFileClick={handleFileClick}
              standalone={standalone}
              onSelect={onSelect}
              onFileDragStart={onFileDragStart}
              folders={visibleFolders}
              onFolderOpen={handleFolderSelect}
              folderDropProps={folderDropProps}
              isFolderOver={isFolderOver}
              onFileMenu={fileMenu.openAt}
              onFolderMenu={folderMenu.openAt}
            />
          ) : (
            <FileList
              files={data?.results || []}
              selectedFiles={selectedFiles}
              onToggleSelect={toggleFileSelection}
              onFileClick={handleFileClick}
              onFileDragStart={onFileDragStart}
              folders={visibleFolders}
              onFolderOpen={handleFolderSelect}
              folderDropProps={folderDropProps}
              isFolderOver={isFolderOver}
              onFileMenu={fileMenu.openAt}
              onFolderMenu={folderMenu.openAt}
              onRefresh={refresh}
              sortField={sortField}
              sortOrder={sortOrder}
              onSort={(field) => {
                if (sortField === field) {
                  setSortAndReset(field, sortOrder === 'asc' ? 'desc' : 'asc');
                } else {
                  setSortAndReset(field, 'asc');
                }
              }}
            />
          )}
          {/* Revalidating with previous data on screen: a corner hint instead
              of unmounting the grid. */}
          {isValidating && !!data && (
            <div className="absolute top-[8px] end-[8px] pointer-events-none rounded-full bg-newBgColorInner/80 border border-newTableBorder p-[6px]">
              <Spinner width={16} height={16} />
            </div>
          )}
        </div>

        {(pages || 0) > 1 && (
          <div className="flex items-center justify-center gap-[8px] mt-[15px]">
            <button
              disabled={page === 0}
              onClick={() => goToPage(Math.max(0, page - 1))}
              className={clsx('p-[8px] rounded-[6px] border border-newColColor transition-all',
                page === 0 ? 'opacity-30 cursor-not-allowed' : 'hover:bg-boxHover text-textColor')}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M10 12L6 8L10 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
            {Array.from({ length: Math.min(pages, 7) }, (_, i) => {
              let pageNum: number;
              if (pages <= 7) {
                pageNum = i;
              } else if (page < 3) {
                pageNum = i;
              } else if (page > pages - 4) {
                pageNum = pages - 7 + i;
              } else {
                pageNum = page - 3 + i;
              }
              return (
                <button
                  key={pageNum}
                  onClick={() => goToPage(pageNum)}
                  className={clsx('w-[36px] h-[36px] rounded-[6px] text-[13px] font-medium transition-all',
                    page === pageNum
                      ? 'bg-[#2B5CD3] text-textColor'
                      : 'text-textColor hover:bg-boxHover border border-newColColor')}
                >
                  {pageNum + 1}
                </button>
              );
            })}
            <button
              disabled={page >= pages - 1}
              onClick={() => goToPage(Math.min(pages - 1, page + 1))}
              className={clsx('p-[8px] rounded-[6px] border border-newColColor transition-all',
                page >= pages - 1 ? 'opacity-30 cursor-not-allowed' : 'hover:bg-boxHover text-textColor')}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M6 4L10 8L6 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          </div>
        )}
      </div>

      {/* Desktop details panel */}
      <div className="hidden lg:block">
        {detailsFile && (
          <FileDetailsPanel
            key={detailsFile.id}
            file={detailsFile}
            onClose={() => setDetailsFile(null)}
            onRefresh={refresh}
          />
        )}
      </div>

      {/* Mobile details drawer */}
      {detailsFile && (
        <div className="fixed inset-0 z-210 flex justify-end lg:hidden">
          <div
            role="button"
            tabIndex={0}
            aria-label={t('close_details_drawer', 'Close details drawer')}
            className="absolute inset-0 bg-black/50"
            onClick={() => setDetailsFile(null)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') {
                e.preventDefault();
                setDetailsFile(null);
              }
            }}
          />
          <div className="relative h-full w-[340px] max-w-[90vw] bg-newBgColor border-s border-studioBorder shadow-2xl flex flex-col">
            <FileDetailsPanel
              key={detailsFile.id}
              file={detailsFile}
              onClose={() => setDetailsFile(null)}
              onRefresh={refresh}
              drawerMode
            />
          </div>
        </div>
      )}

      {fileMenu.menu && (
        <ContextMenu
          x={fileMenu.menu.x}
          y={fileMenu.menu.y}
          items={fileMenuItems(fileMenu.menu.target)}
          onClose={fileMenu.close}
          ariaLabel={t('file_actions', 'File actions')}
        />
      )}

      {folderMenu.menu && (
        <ContextMenu
          x={folderMenu.menu.x}
          y={folderMenu.menu.y}
          items={folderMenuItems(folderMenu.menu.target)}
          onClose={folderMenu.close}
          ariaLabel={t('folder_actions', 'Folder actions')}
        />
      )}

      {showTrash && (
        <div
          role="button"
          tabIndex={0}
          aria-label={t('close_trash', 'Close trash')}
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-[20px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowTrash(false);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') {
              e.preventDefault();
              setShowTrash(false);
            }
          }}
        >
          <div className="bg-newBgColorInner rounded-[12px] w-full max-w-4xl max-h-[80vh] overflow-auto p-[24px]">
            <TrashComponent onClose={() => setShowTrash(false)} />
          </div>
        </div>
      )}
    </div>
  );
};
