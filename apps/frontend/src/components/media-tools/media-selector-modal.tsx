'use client';

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { StockAudio } from './stock-audio';
import { StockPhotos } from './stock-photos';
import { StockVideos } from './stock-videos';
import { StockVectors } from './stock-vectors';
import { StockStickers } from './stock-stickers';
import { StockIcons } from './stock-icons';
import { FileManager } from '@postmill-ai/frontend/components/files/file-manager';
import type { FileItem, FolderRequest } from '@postmill-ai/frontend/components/files/file-manager';
import {
  UploadDestinationNotice,
  type UploadDestination,
} from '@postmill-ai/frontend/components/files/upload-destination-notice';
import { ancestorsOf, type FolderItem } from '@postmill-ai/frontend/components/files/folder.utils';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import {
  useT,
  useTranslationSettings,
} from '@postmill-ai/react/translation/get.transation.service.client';
import { useImportStockMedia } from '@postmill-ai/frontend/components/media-tools/media-import';
import { getMediaPickerUppyLocale } from './media-picker-uppy-locale';
import { useUppyUploader } from '@postmill-ai/frontend/components/files/new.uploader';
import { useUploadCompletionNotice } from '@postmill-ai/frontend/components/files/use-upload-completion-notice';
import type { UploadedFile } from '@postmill-ai/frontend/components/files/upload.types';
import { UPLOAD_ALLOWED_MIME_TYPES } from '@postmill-ai/helpers/upload-limits.client';
import { Dashboard } from '@uppy/react';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import type { StockMediaSelection } from './stock.types';
import { mediaItemFromFileSelection, mediaItemFromStockSelection } from './designer/stock-media-drag';
import { recordFilesUsage } from '@postmill-ai/frontend/components/files/file-usage';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';

export type MediaKind = 'image' | 'video' | 'audio';

/** The stock browser an item came from. Content packs resolve downloads per capability. */
export type StockSourceKind = 'photo' | 'vector' | 'video' | 'sticker' | 'icon' | 'audio';

export interface MediaSelectorItem {
  source: 'stock' | 'file';
  url: string;
  fileId?: string;
  width: number;
  height: number;
  type: MediaKind;
  name?: string;
  thumbnail?: string;
  /** Stock-only metadata used when importing into /files. */
  stockSource?: string;
  /** Provider asset id — content-pack imports mint a licensed download from it. */
  id?: string;
  /** Stock browser kind — selects the correct content-pack capability (photo/vector/icon/…). */
  stockType?: StockSourceKind;
  attribution?: Record<string, unknown>;
  downloadLocation?: string | null;
}

// Your own files lead: the picker exists to attach something you already have,
// so it must not open on a stock-photo wall. `activeTab` takes `tabs[0]`, and
// 'My Files' maps to a null kind (below) so it survives every `kinds` filter —
// which makes it the default everywhere without extra logic.
const ALL_TABS = [
  'My Files',
  'Stock Audio',
  'Stock Icons',
  'Stock Photos',
  'Stock Stickers',
  'Stock Vectors',
  'Stock Videos',
] as const;

export type MediaTab = (typeof ALL_TABS)[number];

const TAB_TO_KIND: Record<MediaTab, MediaKind | null> = {
  'My Files': null,
  'Stock Audio': 'audio',
  'Stock Icons': 'image',
  'Stock Photos': 'image',
  'Stock Stickers': 'image',
  'Stock Vectors': 'image',
  'Stock Videos': 'video',
};

// Tabs are compared/keyed by their canonical English value (ALL_TABS) — only the
// displayed label is translated, via this lookup.
const TAB_LABEL_KEYS: Record<MediaTab, string> = {
  'My Files': 'my_files_tab',
  'Stock Audio': 'stock_audio_tab',
  'Stock Icons': 'stock_icons_tab',
  'Stock Photos': 'stock_photos_tab',
  'Stock Stickers': 'stock_stickers_tab',
  'Stock Vectors': 'stock_vectors_tab',
  'Stock Videos': 'stock_videos_tab',
};

const TAB_LABELS: Record<MediaTab, string> = {
  'My Files': 'My Files',
  'Stock Audio': 'Stock Audio',
  'Stock Icons': 'Stock Icons',
  'Stock Photos': 'Stock Photos',
  'Stock Stickers': 'Stock Stickers',
  'Stock Vectors': 'Stock Vectors',
  'Stock Videos': 'Stock Videos',
};

const useFocusTrap = (
  containerRef: React.RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void
) => {
  const returnRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    returnRef.current = document.activeElement as HTMLElement | null;
    const el = containerRef.current;
    if (!el) return;
    const focusable = el.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    const first = focusable[0] as HTMLElement | undefined;
    const last = focusable[focusable.length - 1] as HTMLElement | undefined;

    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };

    el.addEventListener('keydown', keyHandler);
    const t = setTimeout(() => first?.focus(), 0);
    return () => {
      clearTimeout(t);
      el.removeEventListener('keydown', keyHandler);
      returnRef.current?.focus?.();
    };
  }, [open, onClose, containerRef]);
};

export type MediaSelectionOutcome = void | boolean | string[];

export interface MediaSelectorModalProps {
  open: boolean;
  onClose: () => void;
  /**
   * Contextual heading, e.g. "Background image". Defaults to "Select media".
   * The picker owns its header — never wrap it in `openModal` to add a title.
   */
  title?: React.ReactNode;
  /** Legacy single-select callback. Closes the modal. Default behavior. */
  onSelect?: (item: MediaSelectorItem) => MediaSelectionOutcome | Promise<MediaSelectionOutcome>;
  /** Enables metadata-only outbound drags without changing click selection. */
  onMediaDragStart?: (item: MediaSelectorItem, event: React.DragEvent) => void;
  /** Multi-select mode: keeps the modal open and accumulates selections. */
  multiple?: boolean;
  /** Multi-select confirmation callback. Receives the accumulated batch. */
  onConfirm?: (items: MediaSelectorItem[]) => MediaSelectionOutcome | Promise<MediaSelectionOutcome>;
  /** Context-aware action label for the current selection count. */
  getConfirmLabel?: (count: number) => React.ReactNode;
  /** Record successful file usage, or leave it to a specialized caller. */
  usageAction?: 'insert' | 'replace' | 'none';
  /**
   * Exactly these tabs, in this order — an allow-list that beats `kinds` and
   * `excludeTabs` when given.
   *
   * `kinds` can't separate the image sub-sources (Photos/Vectors/Stickers/Icons
   * all map to `'image'`), so a caller that wants "My Files and stock photos,
   * nothing else" had to spell it out as three exclusions. This says it once.
   */
  tabs?: readonly MediaTab[];
  /** Restrict visible tabs to post-appropriate kinds. Default = all tabs. */
  kinds?: MediaKind[];
  /**
   * Hide specific tabs by name (e.g. `'Stock Icons'`, `'Stock Stickers'`).
   * `kinds` filters by media kind, which cannot distinguish image sub-sources
   * (Photos/Vectors/Stickers/Icons all map to `'image'`); use this to drop an
   * individual stock tab — e.g. the composer hides Icons (SVG → /files/import 415).
   */
  excludeTabs?: readonly string[];
  /**
   * Guarantee the caller receives a real File: stock picks are imported via
   * `POST /files/import` before `onSelect`/`onConfirm` fire, so every item has
   * a `fileId` and a `/files` path. Callers that persist a reference (settings,
   * studios, HeyGen) want this; it replaces six hand-rolled copies of the same
   * fallback. Do NOT combine with a caller that imports the batch itself.
   */
  requireFile?: boolean;
  /** File name used when `requireFile` imports a stock pick. */
  importName?: string;
  /**
   * Controlled destination receipts for the in-picker upload notice.
   * `useMediaPicker` owns this state so a late save that settles after the
   * modal unmounts is restored the next time the picker opens.
   */
  uploadDestinations?: (string | null)[];
  onUploadDestinationsChange?: React.Dispatch<
    React.SetStateAction<(string | null)[]>
  >;
}

export const MediaSelectorModal: React.FC<MediaSelectorModalProps> = ({
  open,
  onClose,
  title,
  onSelect,
  onMediaDragStart,
  multiple,
  onConfirm,
  getConfirmLabel,
  usageAction = 'insert',
  tabs: tabsProp,
  kinds,
  excludeTabs,
  requireFile,
  importName,
  uploadDestinations: controlledUploadDestinations,
  onUploadDestinationsChange,
}) => {
  const t = useT();
  const i18next = useTranslationSettings();
  const uppyLocale = getMediaPickerUppyLocale(i18next.resolvedLanguage);
  const fetch = useFetch();
  const toaster = useToaster();
  const permissions = usePermissions();
  const canCreateMedia = !permissions.isResolved || permissions.hasPermission('media', 'create');
  const importStockMedia = useImportStockMedia();
  const titleId = useId();
  const tabs = useMemo(() => {
    // An explicit list is the caller being specific; honour it verbatim.
    if (tabsProp?.length) return tabsProp.filter((tab) => ALL_TABS.includes(tab));
    const kindFiltered = !kinds?.length
      ? ALL_TABS
      : ALL_TABS.filter((tab) => {
          const kind = TAB_TO_KIND[tab];
          return kind === null || kinds.includes(kind);
        });
    if (!excludeTabs?.length) return kindFiltered;
    return kindFiltered.filter((tab) => !excludeTabs.includes(tab));
  }, [tabsProp, kinds, excludeTabs]);

  /**
   * The one kind this picker accepts, if it accepts exactly one — either stated
   * outright via `kinds`, or implied by a tab list that only has one kind in it.
   * My Files is filtered to that, so you can't pick a file the caller rejects.
   */
  const lockedKind = useMemo((): MediaKind | undefined => {
    if (kinds?.length === 1) return kinds[0];
    const fromTabs = new Set(
      tabs.map((tab) => TAB_TO_KIND[tab as MediaTab]).filter(Boolean) as MediaKind[]
    );
    return fromTabs.size === 1 ? [...fromTabs][0] : undefined;
  }, [kinds, tabs]);
  const [activeTab, setActiveTab] = useState<string>(tabs[0]);
  const [selection, setSelection] = useState<MediaSelectorItem[]>([]);
  const [myFilesFolderId, setMyFilesFolderId] = useState<string | null>(null);
  const [myFilesFolderName, setMyFilesFolderName] = useState<string | null>(null);
  const [myFilesFolderHref, setMyFilesFolderHref] = useState('/files');
  const [myFilesRefreshKey, setMyFilesRefreshKey] = useState(0);
  const handleMyFilesFolderChange = useCallback(
    (folderId: string | null, folderName: string | null, folderHref: string) => {
      setMyFilesFolderId(folderId);
      setMyFilesFolderName(folderName);
      setMyFilesFolderHref(folderHref);
    },
    []
  );
  // Folders an upload landed in while another folder was on screen. Kept in
  // state, not a toast, so the receipt outlives the folder change that hid the
  // saved rows. `null` is All Files. `useMediaPicker` supplies this state so it
  // also outlives the modal closing before a late save settles.
  const [localUploadDestinations, setLocalUploadDestinations] = useState<
    (string | null)[]
  >([]);
  const uploadDestinations =
    controlledUploadDestinations ?? localUploadDestinations;
  const setUploadDestinations =
    onUploadDestinationsChange ?? setLocalUploadDestinations;
  const [folderRequest, setFolderRequest] = useState<FolderRequest | null>(null);
  const folderRequestNonce = useRef(0);
  // The tree `FileManager` fetched, so a saved row's folder id can be named
  // without a second `/files/folders` request. Names are resolved on render so
  // a rename is reflected while the receipt is open.
  const [myFilesFolders, setMyFilesFolders] = useState<FolderItem[]>([]);
  const [processingVideos, setProcessingVideos] = useState<Record<string, FileItem>>({});
  const [isResolving, setIsResolving] = useState(false);
  const [isMediaDragging, setIsMediaDragging] = useState(false);
  const mediaDragActiveRef = useRef(false);
  const mediaDragTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  useFocusTrap(containerRef, open, onClose);

  // Reset selection when modal opens.
  useEffect(() => {
    if (open) setSelection([]);
  }, [open]);

  // Opening the folder a batch landed in makes its rows visible, so its
  // receipt has done its job. Receipts for other destinations stay. Only a
  // folder change counts as opening it: the initial mount while a picker
  // reopens must not discard a late receipt for the root folder (which is
  // also the picker's initial folder id).
  const previousFolderIdRef = useRef<string | null>(myFilesFolderId);
  useEffect(() => {
    if (previousFolderIdRef.current === myFilesFolderId) return;
    previousFolderIdRef.current = myFilesFolderId;
    setUploadDestinations((previous) => {
      const next = previous.filter(
        (destination) => destination !== myFilesFolderId
      );
      return next.length === previous.length ? previous : next;
    });
  }, [myFilesFolderId, setUploadDestinations]);

  // Keep active tab valid when kinds filter changes the tab list.
  useEffect(() => {
    if (!tabs.includes(activeTab as any)) {
      setActiveTab(tabs[0]);
    }
  }, [tabs, activeTab]);

  useEffect(() => () => {
    mediaDragActiveRef.current = false;
    if (mediaDragTimerRef.current !== null) clearTimeout(mediaDragTimerRef.current);
  }, []);

  const notifyUploadComplete = useUploadCompletionNotice();

  const recordUploadDestinations = useCallback(
    (savedFiles: UploadedFile[]) => {
      const destinations = savedFiles
        .map((savedFile) => {
          if (!savedFile?.id) return undefined;
          return savedFile.folderId ?? null;
        })
        .filter((destination): destination is string | null => destination !== undefined);
      if (destinations.length === 0) return;
      setUploadDestinations((previous) => {
        const next = [...previous];
        for (const destination of destinations) {
          if (!next.includes(destination)) next.push(destination);
        }
        return next.length === previous.length ? previous : next;
      });
    },
    [setUploadDestinations]
  );

  const uppy = useUppyUploader({
    allowedFileTypes: Array.from(UPLOAD_ALLOWED_MIME_TYPES).join(','),
    folderId: myFilesFolderId,
    folderName: myFilesFolderName,
    folderHref: myFilesFolderHref,
    active: open,
    cancelOnUnmount: false,
    // Both onUploadSuccess and onLateSavedMedia record the durable
    // /notifications/upload-complete notice for saved rows, including a
    // partially failed Transloadit batch.
    hostReportsUploadComplete: true,
    preserveFilesOnError: true,
    validateBeforeAdd: true,
    onUploadSuccess: (files) => {
      // The per-file toast disappears with the dialog; persist where the batch
      // landed in the notification bell as well, so closing the picker (or
      // switching folders) cannot hide the destination.
      notifyUploadComplete(files as unknown as UploadedFile[]);
    },
    onLateSavedMedia: (files) => {
      // The picker is closed or showing another folder/folder tab, so neither
      // host callback will run. Keep both the durable notification and the
      // in-picker destination receipt for the rows that landed off-screen.
      notifyUploadComplete(files as unknown as UploadedFile[]);
      recordUploadDestinations(files as UploadedFile[]);
    },
    onStart: () => {},
    onEnd: () => {},
    onFileUploadSuccess: (savedFile: FileItem) => {
      toaster.show(
        t('uploaded_file_success', 'Uploaded {{fileName}}.', {
          fileName: savedFile.originalName || savedFile.name,
        }),
        'success'
      );
      // The uploader files each result into the folder that was open when the
      // file was added. If the picker has moved since, the saved row is out of
      // view — the toast above names the file, not where it went, so keep a
      // receipt until the user opens the folder or dismisses it. "Moved" also
      // covers a stock tab: My Files is unmounted there, even when the saved
      // row matches the folder it was last showing.
      const destination = savedFile?.folderId ?? null;
      if (
        savedFile?.id &&
        (destination !== myFilesFolderId || activeTab !== 'My Files')
      ) {
        setUploadDestinations((previous) =>
          previous.includes(destination) ? previous : [...previous, destination]
        );
      }
      if (savedFile.type === 'video' || savedFile.type?.startsWith('video/')) {
        setProcessingVideos((current) => ({ ...current, [savedFile.id]: savedFile }));
      }
      setMyFilesRefreshKey((key) => key + 1);
    },
    onFileUploadError: (_file, message) => {
      toaster.show(message, 'warning');
    },
  });

  const pendingVideoIdsKey = Object.keys(processingVideos).sort().join(',');
  useEffect(() => {
    if (!open || !pendingVideoIdsKey) return;
    const ids = pendingVideoIdsKey.split(',');
    let cancelled = false;
    let polling = false;
    let attempts = 0;

    const removePending = (fileIds: string[]) => {
      const completed = new Set(fileIds);
      setProcessingVideos((current) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => !completed.has(id)))
      );
    };

    const poll = async () => {
      if (cancelled || polling) return;
      polling = true;
      attempts += 1;
      try {
        const response = await fetch(
          `/files/by-ids?ids=${encodeURIComponent(ids.join(','))}`
        );
        if (!response.ok) throw new Error('Thumbnail refresh failed');
        const body = (await response.json()) as { results?: FileItem[] };
        const completed = (body.results || []).filter((file) => file.thumbnail);
        if (!cancelled && completed.length > 0) {
          removePending(completed.map((file) => file.id));
          setMyFilesRefreshKey((key) => key + 1);
        }
      } catch {
        // The upload is already usable; polling is best-effort.
      } finally {
        polling = false;
      }
      if (!cancelled && attempts >= 15) removePending(ids);
    };

    void poll();
    const interval = setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [fetch, open, pendingVideoIdsKey]);

  const uploadDestinationItems: UploadDestination[] = uploadDestinations.map(
    (folderId) => {
      if (folderId === null) {
        return { folderId, name: t('all_files', 'All Files') };
      }
      const trail = ancestorsOf(myFilesFolders, folderId);
      return {
        folderId,
        name: trail.length ? trail.map((folder) => folder.name).join(' / ') : null,
      };
    }
  );

  const handleFolderRequestHandled = useCallback((nonce: number) => {
    setFolderRequest((current) =>
      current?.nonce === nonce ? null : current
    );
  }, []);

  const openUploadDestination = (folderId: string | null) => {
    setUploadDestinations((previous) =>
      previous.filter((destination) => destination !== folderId)
    );
    // The embedded manager only exists on My Files; on a stock tab the click
    // would otherwise discard the receipt and point a request at nothing.
    setActiveTab('My Files');
    folderRequestNonce.current += 1;
    setFolderRequest({ folderId, nonce: folderRequestNonce.current });
  };

  if (!open) return null;

  // `requireFile` turns a stock pick into a real File before the caller sees it,
  // so no caller has to hand-roll the import fallback. Failure keeps the dialog
  // open — silently handing back a fileId-less item is what used to strand picks.
  const resolveItems = async (items: MediaSelectorItem[]) => {
    if (!requireFile) return items;
    setIsResolving(true);
    try {
      return await Promise.all(
        items.map((item) => importStockMedia(item, { name: importName }))
      );
    } catch (err) {
      toaster.show(
        (err as Error).message || t('import_failed', 'Import failed'),
        'warning'
      );
      return null;
    } finally {
      setIsResolving(false);
    }
  };

  const trackUsage = async (items: MediaSelectorItem[], outcome: MediaSelectionOutcome) => {
    if (usageAction === 'none' || outcome === false) return;
    const fileIds = Array.isArray(outcome)
      ? outcome
      : items.map((item) => item.fileId).filter((id): id is string => !!id);
    await recordFilesUsage(fetch, fileIds, usageAction);
  };

  const finalize = async (item: MediaSelectorItem) => {
    if (multiple) {
      setSelection((prev) => {
        const exists = prev.some(
          (p) => p.source === item.source && p.url === item.url
        );
        if (exists) return prev;
        return [...prev, item];
      });
      return;
    }
    const resolved = await resolveItems([item]);
    if (!resolved) return;
    // Close as soon as *our* work is done. Callers do their own async work
    // (folder-scoped imports, uploads) behind placeholder UI and expect the
    // dialog to be gone by then.
    onClose();
    if (onSelect) {
      const outcome = await onSelect(resolved[0]);
      await trackUsage(resolved, outcome);
    }
  };

  const startMediaDrag = (item: MediaSelectorItem, event: React.DragEvent) => {
    if (!onMediaDragStart) return;
    onMediaDragStart(item, event);
    mediaDragActiveRef.current = true;
    if (mediaDragTimerRef.current !== null) clearTimeout(mediaDragTimerRef.current);
    // Chromium cancels the drag if its origin stops hit-testing during dragstart.
    mediaDragTimerRef.current = setTimeout(() => {
      mediaDragTimerRef.current = null;
      if (mediaDragActiveRef.current) setIsMediaDragging(true);
    }, 0);
  };
  const stockDragProps = onMediaDragStart && canCreateMedia ? {
    onDragStart: (item: StockMediaSelection, event: React.DragEvent<HTMLButtonElement>) =>
      startMediaDrag(mediaItemFromStockSelection(item), event),
  } : {};

  const handleStockSelect = (item: {
    url: string;
    width: number;
    height: number;
    thumbnail?: string;
    type: MediaKind;
    name?: string;
    source?: string;
    id?: string;
    stockType?: StockSourceKind;
    attribution?: Record<string, unknown>;
    downloadLocation?: string | null;
  }) => {
    if (!canCreateMedia) return;
    finalize({
      source: 'stock',
      url: item.url,
      width: item.width,
      height: item.height,
      thumbnail: item.thumbnail,
      type: item.type,
      name: item.name,
      stockSource: item.source,
      id: item.id,
      stockType: item.stockType,
      attribution: item.attribution,
      downloadLocation: item.downloadLocation,
    });
  };

  const handleFileSelect = (items: FileItem[]) => {
    const item = items[0];
    if (!item) return;
    finalize(mediaItemFromFileSelection(item));
  };

  const removeSelection = (index: number) => {
    setSelection((prev) => prev.filter((_, i) => i !== index));
  };

  const confirmSelection = async () => {
    if (selection.length === 0) return;
    const resolved = await resolveItems(selection);
    if (!resolved) return;
    onClose();
    if (onConfirm) {
      const outcome = await onConfirm(resolved);
      await trackUsage(resolved, outcome);
    }
  };

  return (
    <div
      className={clsx(
        'fixed inset-0 z-100 flex items-center justify-center bg-black/50',
        isMediaDragging && 'pointer-events-none opacity-0'
      )}
      onDragEnd={(event) => {
        if (!mediaDragActiveRef.current) return;
        mediaDragActiveRef.current = false;
        if (mediaDragTimerRef.current !== null) {
          clearTimeout(mediaDragTimerRef.current);
          mediaDragTimerRef.current = null;
        }
        setIsMediaDragging(false);
        if (event.dataTransfer.dropEffect === 'copy') onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="presentation"
    >
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="media-picker"
        // One size on every surface. The multi-select tray is a band inside this
        // fixed height, not a different dialog — resizing per mode is how the
        // picker came to look like a different component per caller.
        className="bg-newBgColor border border-studioBorder rounded-xl flex flex-col w-[880px] max-w-[calc(100vw-24px)] h-[min(700px,calc(100vh-80px))]"
      >
        <div className="px-5 pt-4 border-b border-studioBorder shrink-0">
          <div className="flex items-start justify-between gap-4">
            <h2
              id={titleId}
              className="text-[18px] font-[600] text-textColor truncate min-w-0"
            >
              {title ?? t('select_media', 'Select media')}
            </h2>
            {/* Single-select + requireFile imports after the click with no
                confirm button to hang a spinner on — say so, or the dialog just
                sits there. */}
            {isResolving && (
              <span
                role="status"
                className="flex items-center gap-2 text-[12px] text-newTextColor/65 shrink-0"
              >
                <span className="w-3 h-3 border-2 border-current border-t-transparent rounded-full animate-spin" />
                {t('importing_media', 'Importing…')}
              </span>
            )}
            <button
              className="text-newTextColor/60 hover:text-textColor text-lg shrink-0 leading-none"
              onClick={onClose}
              aria-label={t('close_media_selector', 'Close media selector')}
              title={t('close_media_selector', 'Close media selector')}
            >
              ✕
            </button>
          </div>
          <OverflowTabs
            items={tabs.map((tab) => ({
              key: tab,
              label: t(TAB_LABEL_KEYS[tab], TAB_LABELS[tab]),
            }))}
            activeKey={activeTab}
            onSelect={setActiveTab}
            ariaLabel={t('more_media_sources', 'More media sources')}
            listAriaLabel={t('media_source_aria', 'Media source')}
            className="mt-3 pb-2"
            renderItem={(item, { active, slotProps, tabProps }) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-overflow-slot={slotProps['data-overflow-slot']}
                {...tabProps}
                className={clsx(
                  'px-4 py-1.5 rounded-sm text-sm font-medium whitespace-nowrap transition-colors',
                  slotProps.className,
                  active
                    ? 'bg-[#2B5CD3] text-white'
                    : 'text-newTextColor/60 hover:text-textColor'
                )}
                onClick={() => setActiveTab(item.key)}
              >
                {item.label}
              </button>
            )}
          />
        </div>
        <div className="flex-1 overflow-y-auto p-4">
          <UploadDestinationNotice
            destinations={uploadDestinationItems}
            onOpen={openUploadDestination}
            onDismiss={() => setUploadDestinations([])}
          />
          {activeTab === 'Stock Audio' && (
            <StockAudio mode="select" onSelectFull={handleStockSelect} canImport={canCreateMedia} {...stockDragProps} />
          )}
          {activeTab === 'Stock Photos' && (
            <StockPhotos mode="select" onSelectFull={handleStockSelect} canImport={canCreateMedia} {...stockDragProps} />
          )}
          {activeTab === 'Stock Videos' && (
            <StockVideos mode="select" onSelectFull={handleStockSelect} canImport={canCreateMedia} {...stockDragProps} />
          )}
          {activeTab === 'Stock Vectors' && (
            <StockVectors mode="select" onSelectFull={handleStockSelect} canImport={canCreateMedia} {...stockDragProps} />
          )}
          {activeTab === 'Stock Stickers' && (
            <StockStickers mode="select" onSelectFull={handleStockSelect} canImport={canCreateMedia} {...stockDragProps} />
          )}
          {activeTab === 'Stock Icons' && (
            <StockIcons mode="select" onSelectFull={handleStockSelect} canImport={canCreateMedia} {...stockDragProps} />
          )}
          {activeTab === 'My Files' && (
            <div className="flex flex-col gap-3">
              {canCreateMedia && (
                <div className="media-picker-uploader rounded-lg border border-dashed border-newColColor bg-newBgColorInner overflow-hidden">
                  <Dashboard
                    uppy={uppy}
                    id={`media-picker-uploader-${titleId}`}
                    width="100%"
                    height={260}
                    showProgressDetails
                    hideUploadButton
                    hidePauseResumeButton
                    proudlyDisplayPoweredByUppy={false}
                    note={myFilesFolderId
                      ? t('uploading_to_selected_folder', 'Uploading to the selected folder')
                      : t('uploading_to_all_files', 'Uploading to All Files')}
                    locale={{
                      ...uppyLocale,
                      strings: {
                        ...uppyLocale.strings,
                        dashboardTitle: t('upload_media', 'Upload media'),
                        dropPasteFiles: t(
                          'drop_files_browse',
                          'Drop files here or %{browseFiles}'
                        ),
                        browseFiles: t('browse_files', 'browse files'),
                        dropHint: t('drop_files_here', 'Drop your files here'),
                        addMoreFiles: t('add_more_files', 'Add more files'),
                        addMore: t('add_more', 'Add more'),
                        removeFile: t('remove_file', 'Remove file'),
                        retryUpload: t('retry_upload', 'Retry upload'),
                        cancelUpload: t('cancel_upload', 'Cancel upload'),
                        uploadComplete: t('upload_complete', 'Upload complete'),
                        error: t('error', 'Error'),
                      },
                    }}
                  />
                </div>
              )}
              {Object.values(processingVideos).length > 0 && (
                <div className="flex flex-col gap-2" aria-live="polite">
                  {Object.values(processingVideos).map((file) => (
                    <div
                      key={file.id}
                      role="status"
                      className="flex items-center gap-3 rounded-lg border border-newTableBorder bg-newBgColorInner p-2"
                    >
                      <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-sm bg-newSettings text-newTextColor/60">
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                          <path d="M8 5v14l11-7z" />
                        </svg>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm text-textColor">
                          {file.originalName || file.name}
                        </div>
                        <div className="text-xs text-newTableText">
                          {t('processing_video', 'Processing video…')}
                        </div>
                      </div>
                      <span className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin text-newTextColor/60" />
                    </div>
                  ))}
                </div>
              )}
              <FileManager
                onSelect={handleFileSelect}
                onFileDragStart={onMediaDragStart
                  ? (file, event) => startMediaDrag(mediaItemFromFileSelection(file), event)
                  : undefined}
                onFolderChange={handleMyFilesFolderChange}
                folderRequest={folderRequest}
                onFolderRequestHandled={handleFolderRequestHandled}
                onFoldersLoaded={setMyFilesFolders}
                refreshKey={myFilesRefreshKey}
                sidebarMode="drawer"
                lockedType={lockedKind}
              />
            </div>
          )}
        </div>

        {multiple && (
          <div className="border-t border-studioBorder px-5 py-3 flex items-center gap-3">
            <div className="flex-1 flex items-center gap-2 overflow-x-auto">
              {selection.length === 0 && (
                <span className="text-sm text-newTextColor/65">
                  {t('click_items_to_select', 'Click items to select them')}
                </span>
              )}
              {selection.map((item, index) => (
                <div
                  key={`${item.source}-${item.url}-${index}`}
                  className="flex items-center gap-2 px-2 py-1 rounded-sm bg-newBgColorInner border border-newColColor shrink-0"
                >
                  {item.thumbnail || item.source === 'stock' ? (
                    // eslint-disable-next-line @next/next/no-img-element -- external media thumbnail
                    <img
                      src={item.thumbnail || item.url}
                      alt=""
                      className="w-6 h-6 rounded-sm object-cover"
                    />
                  ) : (
                    <div className="w-6 h-6 rounded-sm bg-newColColor" />
                  )}
                  <span className="text-xs text-textColor truncate max-w-[120px]">
                    {item.name || item.url.split('/').pop() || t('selected', 'Selected')}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeSelection(index)}
                    className="text-newTextColor/60 hover:text-textColor"
                    aria-label={t('remove', 'Remove')}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <button
              type="button"
              disabled={selection.length === 0 || isResolving}
              onClick={confirmSelection}
              className="px-4 py-2 rounded-sm bg-[#2B5CD3] text-white text-sm font-medium shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isResolving
                ? t('importing_media', 'Importing…')
                : getConfirmLabel?.(selection.length) ?? (
                    selection.length === 0
                      ? t('add_selected_media', 'Add selected media')
                      : t('add_selected_media_count', 'Add {{count}} selected media', {
                          count: selection.length,
                        })
                  )}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
