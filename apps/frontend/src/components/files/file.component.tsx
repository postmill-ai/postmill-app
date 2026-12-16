'use client';

import React, {
  FC,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import clsx from 'clsx';
import { VideoFrame } from '@postmill-ai/react/helpers/video.frame';
import dynamic from 'next/dynamic';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { AiImage } from '@postmill-ai/frontend/components/launches/ai.image';
import { useMediaToolsStatus } from '@postmill-ai/frontend/components/layout/use-media-tools-status';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import i18next from '@postmill-ai/react/translation/i18next';
import { ReactSortable } from 'react-sortablejs';
import { MediaComponentInner } from '@postmill-ai/frontend/components/launches/helpers/media.settings.component';
import { AiVideo } from '@postmill-ai/frontend/components/launches/ai.video';
import { AiBestTime } from '@postmill-ai/frontend/components/launches/ai.best-time';
import { AiContentTools } from '@postmill-ai/frontend/components/launches/ai.content.tools';
import { AiPromptLibraryInsert } from '@postmill-ai/frontend/components/launches/ai.prompt-library.insert';
import { AiSearch } from '@postmill-ai/frontend/components/launches/ai.search';
import { InlineSuggestToggle } from '@postmill-ai/frontend/components/composer/ghost-completion/inline-suggest-toggle';
import {
  ToolbarDropdown,
  MenuItem,
  SparkleIcon,
} from '@postmill-ai/frontend/components/composer/toolbar-dropdown';
import {
  useDecisionModal,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DragHandleIcon,
  InsertMediaIcon,
  VerticalDividerIcon,
} from '@postmill-ai/frontend/components/ui/icons';
import { RemoveBadge } from '@postmill-ai/frontend/components/ui/remove-badge';
import { MediaSelectorItem } from '@postmill-ai/frontend/components/media-tools/media-selector-modal';
import { stockImportFields } from '@postmill-ai/frontend/components/media-tools/media-import';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';
import { useComposerImportFolder } from '@postmill-ai/frontend/components/composer/use-composer-import-folder';
import { KebabMenu } from '@postmill-ai/frontend/components/ui/kebab-menu';
import { ComposerMediaViewer } from './composer-media-viewer';
import { useOpenFileInDesigner } from './use-open-file-in-designer';
import {
  composerMediaDropIndex,
  composerMediaFile,
  composerMediaType,
  moveComposerMedia,
  normalizeComposerMedia,
} from './composer-media';
import {
  ComposerMedia,
  getValidMediaDimensions,
} from '@postmill-ai/frontend/components/composer/media';
const Designer = dynamic(
  () => import('@postmill-ai/frontend/components/media-tools/designer/designer').then(
    (m) => m.Designer
  ),
  { ssr: false }
);
export const Pagination: FC<{
  current: number;
  totalPages: number;
  setPage: (num: number) => void;
}> = (props) => {
  const t = useT();

  const { current, totalPages, setPage } = props;

  const paginationItems = useMemo(() => {
    // Convert to 1-based for algorithm (current is 0-based)
    const c = current + 1;
    const m = totalPages;

    // If total pages <= 10, show all pages
    if (m <= 10) {
      return Array.from({ length: m }, (_, i) => i + 1);
    }

    const delta = 3;
    const left = c - delta;
    const right = c + delta + 1;
    const range: number[] = [];
    const rangeWithDots: (number | '...')[] = [];
    let l: number | undefined;

    // Build the range of pages to show
    for (let i = 1; i <= m; i++) {
      if (i === 1 || i === m || (i >= left && i < right)) {
        range.push(i);
      }
    }

    // Add dots where there are gaps
    for (const i of range) {
      if (l !== undefined) {
        if (i - l === 2) {
          rangeWithDots.push(l + 1);
        } else if (i - l !== 1) {
          rangeWithDots.push('...');
        }
      }
      rangeWithDots.push(i);
      l = i;
    }

    // Limit to maximum 10 items by trimming pages near edges if needed
    while (rangeWithDots.length > 10) {
      const currentIndex = rangeWithDots.findIndex((item) => item === c);
      if (currentIndex !== -1 && currentIndex > rangeWithDots.length / 2) {
        // Current is in second half, remove one item from start side
        rangeWithDots.splice(2, 1);
      } else {
        // Current is in first half, remove one item from end side
        rangeWithDots.splice(-3, 1);
      }
    }

    return rangeWithDots;
  }, [current, totalPages]);

  return (
    <ul className="flex flex-row items-center gap-1 justify-center mt-[15px]">
      <li className={clsx(current === 0 && 'opacity-20 pointer-events-none')}>
        <button
          type="button"
          className="cursor-pointer inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 h-10 px-4 py-2 gap-1 ps-2.5 text-gray-400 hover:text-white border-[#1F1F1F] hover:bg-boxHover"
          aria-label={t('go_to_previous_page', 'Go to previous page')}
          onClick={() => setPage(current - 1)}
          disabled={current === 0}
        >
          <ChevronLeftIcon className="lucide lucide-chevron-left h-4 w-4" />
          <span>{t('previous', 'Previous')}</span>
        </button>
      </li>
      {paginationItems.map((item, index) => (
        <li key={item === '...' ? `ellipsis-${index}` : item}>
          {item === '...' ? (
            <span className="inline-flex items-center justify-center h-10 w-10 text-textColor select-none">
              ...
            </span>
          ) : (
            <button
              type="button"
              aria-current={current === item - 1 ? 'page' : undefined}
              onClick={() => setPage(item - 1)}
              disabled={current === item - 1}
              className={clsx(
                'cursor-pointer inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 border hover:bg-boxHover h-10 w-10 hover:text-white border-newBorder',
                current === item - 1
                  ? 'bg-btnPrimary text-white!'
                  : 'text-textColor hover:text-white'
              )}
            >
              {item}
            </button>
          )}
        </li>
      ))}
      <li
        className={clsx(
          current + 1 === totalPages && 'opacity-20 pointer-events-none'
        )}
      >
        <button
          type="button"
          className="text-textColor hover:text-white group cursor-pointer inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 h-10 px-4 py-2 gap-1 pe-2.5 text-gray-400 border-[#1F1F1F] hover:bg-boxHover"
          aria-label={t('go_to_next_page', 'Go to next page')}
          onClick={() => setPage(current + 1)}
          disabled={current + 1 === totalPages}
        >
          <span>{t('next', 'Next')}</span>
          <ChevronRightIcon className="lucide lucide-chevron-right h-4 w-4" />
        </button>
      </li>
    </ul>
  );
};
type MediaSlot =
  | { kind: 'media'; data: ComposerMedia }
  | { kind: 'pending'; key: string; url: string; thumbnail?: string };

export const MultiFileComponent: FC<{
  label: string;
  description: string;
  mediaNotAvailable?: boolean;
  carousel?: boolean;
  dummy: boolean;
  allData: {
    content: string;
    id?: string;
    image?: ComposerMedia[];
  }[];
  value?: ComposerMedia[];
  text: string;
  onContentToolsInsert?: (
    content: string,
    mode: 'append' | 'replace'
  ) => boolean;
  name: string;
  error?: any;
  onOpen?: () => void;
  onClose?: () => void;
  toolBar?: React.ReactNode;
  information?: React.ReactNode;
  onChange: (event: {
    target: {
      name: string;
      value?: ComposerMedia[];
    };
  }) => void;
}> = (props) => {
  const {
    name,
    error,
    text,
    onContentToolsInsert,
    onChange,
    value,
    dummy,
    toolBar,
    information,
    mediaNotAvailable,
    carousel = false,
  } = props;
  const user = useUser();
  const modals = useModals();
  const decision = useDecisionModal();
  const { openFile: openFileInDesigner } = useOpenFileInDesigner();
  const t = useT();
  const toaster = useToaster();
  const fetch = useFetch();
  const findOrCreateImportFolder = useComposerImportFolder();
  // Per-tool media availability — optimistic while loading, fail-open on error (a status
  // outage must not silently kill the AI buttons). Gates AI Image / AI Video so we don't
  // offer a generation the org has no provider for (it would 409 server-side).
  const { operationAvailable } = useMediaToolsStatus();
  const [pendingMedia, setPendingMedia] = useState<
    { key: string; url: string; thumbnail?: string }[]
  >([]);
  const canceledPendingMedia = useRef(new Set<string>());

  const mediaDirectory = useMediaDirectory();
  const photoOnly =
    !!value?.length &&
    value.every((media) => composerMediaType(media.path) === 'image');
  const currentValue = useRef(value);
  useEffect(() => {
    currentValue.current = value;
  }, [value]);
  const changeMedia = useCallback(
    (m: ComposerMedia | ComposerMedia[]) => {
      const mediaArray = Array.isArray(m) ? m : [m];
      const nextValue = [...(currentValue.current || []), ...mediaArray];
      currentValue.current = nextValue;
      onChange({
        target: {
          name,
          value: nextValue,
        },
      });
    },
    [name, onChange]
  );

  const importStock = useCallback(
    async (item: MediaSelectorItem, folderId: string) => {
      // Content packs must be minted from their provider id (+ capability), not
      // imported from the search preview URL. `stockImportFields` also picks the
      // capability from the stock browser kind (photo/vector/icon/...), and
      // throws rather than letting a preview through when the id is missing.
      const { type, downloadLocation } = stockImportFields(item);
      const body: Record<string, any> = {
        url: item.url,
        name:
          item.name ||
          i18next.t('stock_import_fallback', 'stock-import', { lng: i18next.resolvedLanguage || 'en' }),
        folderId,
        type,
        source: item.stockSource,
        attribution: item.attribution,
      };
      if (downloadLocation) {
        body.downloadLocation = downloadLocation;
      }
      const res = await fetch('/files/import', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => 'Import failed');
        throw new Error(text);
      }
      return (await res.json()) as { id: string; path: string };
    },
    [fetch]
  );

  const handleConfirm = useCallback(
    async (items: MediaSelectorItem[]) => {
      if (items.length === 0) return;

      const fileItems = items.filter((i) => i.source === 'file');
      const stockItems = items.filter((i) => i.source === 'stock');
      const usedFileIds = fileItems.map((item) => item.fileId).filter((id): id is string => !!id);

      // Add file picks immediately.
      if (fileItems.length > 0) {
        changeMedia(
          fileItems.map((i) => ({
            id: i.fileId!,
            path: i.url,
            thumbnail: i.thumbnail,
            ...getValidMediaDimensions(i),
          }))
        );
      }

      if (stockItems.length === 0) return usedFileIds;

      // Resolve the dated folder once for the batch.
      let folderId: string;
      try {
        folderId = await findOrCreateImportFolder();
      } catch (err) {
        toaster.show(
          (err as Error).message || t('import_folder_failed', 'Failed to prepare import folder'),
          'warning'
        );
        return usedFileIds;
      }

      // Add pending placeholders.
      const pendingKeys = stockItems.map(
        (i, idx) => `pending-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`
      );
      setPendingMedia((prev) => [
        ...prev,
        ...stockItems.map((i, idx) => ({
          key: pendingKeys[idx],
          url: i.url,
          thumbnail: i.thumbnail,
        })),
      ]);

      // Import in parallel; per-item failure is isolated.
      const importedIds = await Promise.all(
        stockItems.map(async (item, idx) => {
          const key = pendingKeys[idx];
          try {
            const imported = await importStock(item, folderId);
            setPendingMedia((prev) => prev.filter((p) => p.key !== key));
            if (canceledPendingMedia.current.delete(key)) return;
            changeMedia([
              {
                id: imported.id,
                path: imported.path,
                thumbnail: item.thumbnail,
                ...getValidMediaDimensions(item),
              },
            ]);
            return imported.id;
          } catch (err) {
            setPendingMedia((prev) => prev.filter((p) => p.key !== key));
            if (canceledPendingMedia.current.delete(key)) return;
            toaster.show(
              t(
                'stock_import_failed_with_message',
                '{{item}} Import failed: {{message}}',
                {
                  item: item.name || t('stock_item', 'Stock item'),
                  message: (err as Error).message,
                }
              ),
              'warning'
            );
          }
        })
      );
      return [...usedFileIds, ...importedIds.filter((id): id is string => !!id)];
    },
    [changeMedia, findOrCreateImportFolder, importStock, t, toaster]
  );

  const mediaPicker = useMediaPicker({
    title: t('insert_media', 'Insert media'),
    multiple: true,
    kinds: ['image', 'video'],
    // Canonical tab identifiers; the displayed labels are translated inside the
    // picker via TAB_LABEL_KEYS. Icons are SVG, which /files/import rejects.
    excludeTabs: ['Stock Stickers', 'Stock Icons'],
    // Deliberately no `requireFile`: this flow imports stock into a dated
    // "Composer imports" folder itself, with placeholder tiles while it runs.
    getConfirmLabel: (count) => count === 0
      ? t('add_to_post', 'Add to post')
      : t('add_to_post_count', 'Add {{count}} to post', { count }),
    onConfirm: handleConfirm,
  });

  const viewerOpener = useRef<{ element: HTMLElement; index: number } | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dragging, setDragging] = useState<{ from: number; to: number } | null>(null);
  const [removedMedia, setRemovedMedia] = useState<{
    item: ComposerMedia;
    index: number;
    photoOnly: boolean;
  } | null>(null);

  const updateMedia = useCallback(
    (next: ComposerMedia[]) => {
      onChange({
        target: { name, value: next.map(normalizeComposerMedia) },
      });
    },
    [name, onChange]
  );

  useEffect(
    () => () => {
      if (undoTimer.current) clearTimeout(undoTimer.current);
    },
    []
  );

  const updateViewerMedia = useCallback(
    (update: (items: ComposerMedia[]) => ComposerMedia[]) => {
      updateMedia(update(currentValue.current || []));
    },
    [updateMedia]
  );

  const moveMedia = useCallback(
    (from: number, to: number) => {
      updateMedia(moveComposerMedia(currentValue.current || [], from, to));
    },
    [updateMedia]
  );

  const removeMedia = useCallback(
    (index: number) => {
      const media = currentValue.current || [];
      const item = media[index];
      if (!item) return;
      if (undoTimer.current) clearTimeout(undoTimer.current);
      setRemovedMedia({
        item,
        index,
        photoOnly: media.every(
          (mediaItem) => composerMediaType(mediaItem.path) === 'image'
        ),
      });
      updateMedia(media.filter((_, mediaIndex) => mediaIndex !== index));
      undoTimer.current = setTimeout(() => setRemovedMedia(null), 6000);
    },
    [updateMedia]
  );

  const undoRemove = useCallback(() => {
    if (!removedMedia) return;
    if (undoTimer.current) clearTimeout(undoTimer.current);
    const next = [...(currentValue.current || [])];
    next.splice(Math.min(removedMedia.index, next.length), 0, removedMedia.item);
    updateMedia(next);
    setRemovedMedia(null);
  }, [removedMedia, updateMedia]);

  const openDesigner = useCallback(
    async (media: ComposerMedia, initialTool?: 'crop') => {
      const confirmed = await decision.open({
        title: initialTool
          ? t('crop_in_designer', 'Crop in Designer')
          : t('edit_in_designer', 'Edit in Designer'),
        description: t(
          'designer_leaves_composer_warning',
          'Opening the Designer leaves this composer. Continue only if you have saved your post or are comfortable losing unsaved changes.'
        ),
        approveLabel: t('open_designer', 'Open Designer'),
        cancelLabel: t('cancel', 'Cancel'),
      });
      if (!confirmed) return;
      await openFileInDesigner(
        composerMediaFile(media),
        modals.closeAll,
        { source: 'composer', initialTool }
      );
    },
    [decision, modals, openFileInDesigner, t]
  );

  const openMediaSettings = useCallback(
    (index: number, focusAlt = false) => {
      const media = (currentValue.current || [])[index];
      if (!media) return;
      modals.openModal({
        title: t('media_settings', 'Media Settings'),
        children: (close) => (
          <MediaComponentInner
            media={media as any}
            onClose={close}
            onSelect={(selectedValue: any) => {
              updateMedia(
                (currentValue.current || []).map((item, mediaIndex) =>
                  mediaIndex === index
                    ? normalizeComposerMedia({
                        ...item,
                        ...selectedValue,
                        id: item.id,
                        path: selectedValue.path || item.path,
                      })
                    : item
                )
              );
            }}
          />
        ),
      });
      if (focusAlt) {
        window.setTimeout(() => {
          document.querySelector<HTMLInputElement>('#media-alt-text')?.focus();
        }, 0);
      }
    },
    [modals, t, updateMedia]
  );

  const openViewer = useCallback(
    (index: number, opener: HTMLElement) => {
      const items = currentValue.current || [];
      if (!items[index]) return;
      viewerOpener.current = { element: opener, index };
      modals.openModal({
        ariaLabel: t('media_viewer', 'Media viewer'),
        removeLayout: true,
        fullScreen: true,
        closeOnEscape: true,
        onClose: () => {
          window.setTimeout(() => {
            const openerState = viewerOpener.current;
            if (openerState?.element.isConnected) {
              openerState.element.focus();
              return;
            }
            document
              .querySelectorAll<HTMLElement>('[data-composer-media-view]')
              [Math.min(openerState?.index || 0, Math.max(0, (currentValue.current?.length || 1) - 1))]
              ?.focus();
          }, 0);
        },
        children: (close) => (
          <ComposerMediaViewer
            items={items}
            initialIndex={index}
            onChange={updateViewerMedia}
            onRemove={(mediaIndex) => {
              close();
              removeMedia(mediaIndex);
            }}
            onOpenDesigner={openDesigner}
            close={close}
          />
        ),
      });
    },
    [modals, openDesigner, removeMedia, t, updateViewerMedia]
  );

  const clearPending = useCallback(
    (key: string) => () => {
      canceledPendingMedia.current.add(key);
      setPendingMedia((prev) => prev.filter((p) => p.key !== key));
    },
    []
  );

  return (
    <>
      <div className="b1 flex flex-col gap-[8px] rounded-bl-[8px] select-none w-full">
        {carousel && (value?.length || 0) > 1 && (
          <div className="flex flex-wrap items-center gap-[8px] px-[12px] pt-[10px] text-[12px] text-newTableText">
            <span>
              {t(
                photoOnly ? 'carousel_photo_count' : 'carousel_media_count',
                photoOnly
                  ? '{{count}} photos · Carousel'
                  : '{{count}} media items · Carousel',
                { count: value!.length }
              )}
              {' · '}
              {t(
                'carousel_reorder_cover_hint',
                'Drag to change the order. The first one is the cover'
              )}
            </span>
            <Button secondary onClick={mediaPicker.open} className="ms-auto">
              {t('add_more', '+ Add more')}
            </Button>
          </div>
        )}
        <div
          className="flex flex-wrap gap-[12px] px-[12px] py-[10px] rounded-[5px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-btnPrimary"
          role="group"
          aria-label={t('media', 'Media')}
          tabIndex={-1}
          data-composer-media-list
        >
          {!!value && (
            <ReactSortable
              list={value}
              setList={updateMedia}
              className="flex flex-wrap gap-[12px] sortable-container"
              animation={200}
              swap={false}
              handle=".dragging"
              ghostClass="sortable-ghost"
              onStart={(event) => {
                const from = event.oldIndex || 0;
                setDragging({ from, to: from });
              }}
              onMove={(event) => {
                const from = Number(event.dragged.getAttribute('data-media-index'));
                const to = composerMediaDropIndex(
                  event.to,
                  event.dragged,
                  event.related,
                  event.willInsertAfter
                );
                if (Number.isFinite(from) && to !== null) {
                  setDragging({ from, to });
                }
                return true;
              }}
              onEnd={() => setDragging(null)}
            >
              {value.map((media, index) => (
                <div
                  key={`${media.id}-${index}`}
                  data-media-index={index}
                  className="group/media relative h-[72px] w-[72px] lg:custom:h-[48px] lg:custom:w-[48px] rounded-[7px] border-2 border-newTableBorder transition-all [&.sortable-ghost]:border-dashed [&.sortable-ghost]:bg-newSettings"
                >
                  <div className="media-content group relative h-full w-full overflow-hidden rounded-[5px] group-[.sortable-ghost]/media:hidden">
                    <button
                      type="button"
                      data-composer-media-view
                      onClick={(event) => openViewer(index, event.currentTarget)}
                      className="h-full w-full cursor-pointer"
                      aria-label={t(
                        photoOnly ? 'view_photo_number' : 'view_media_number',
                        photoOnly
                          ? 'View photo {{number}}'
                          : 'View media {{number}}',
                        { number: index + 1 }
                      )}
                    >
                      {composerMediaType(media.path) === 'video' ? (
                        <VideoFrame url={mediaDirectory.set(media?.path)} />
                      ) : composerMediaType(media.path) === 'audio' ? (
                        <span className="flex h-full w-full items-center justify-center">
                          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" className="text-textColor/60" aria-hidden="true">
                            <path d="M2 10V14C2 15.1046 2.89543 16 4 16H6L11.2929 20.2929C11.7458 20.7458 12.5 20.4243 12.5 19.8047V4.19534C12.5 3.57571 11.7458 3.25419 11.2929 3.70711L6 8H4C2.89543 8 2 8.89543 2 10Z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                            <path d="M15.5355 8.46448C16.4684 9.39734 16.9948 10.6611 17 11.9927C17.0052 13.3243 16.4888 14.5921 15.564 15.5355" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        </span>
                      ) : (
                        // eslint-disable-next-line @next/next/no-img-element -- Media URLs may point to arbitrary external storage endpoints configured per org; next/image remotePatterns would need dynamic per-org configuration.
                        <img
                          alt={media.alt || t('media', 'Media')}
                          className="h-full w-full object-cover"
                          src={mediaDirectory.set(media?.path)}
                        />
                      )}
                      <span className="absolute inset-0 flex items-center justify-center bg-black/60 text-[11px] font-[600] text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                        {t('view', 'View')}
                      </span>
                    </button>
                    <span className="absolute top-[3px] start-[3px] rounded-[4px] bg-black/75 px-[5px] py-[1px] text-[11px] font-[600] text-white">
                      {index + 1}
                    </span>
                    {carousel && value.length > 1 && index === 0 && (
                      <span className="absolute inset-x-0 bottom-0 bg-btnPrimary px-[4px] py-[2px] text-center text-[10px] font-[600] text-white">
                        {t('cover', 'Cover')}
                      </span>
                    )}
                  </div>
                  <div className="drop-here absolute inset-0 hidden items-center justify-center text-center text-[10px] font-[600] text-newTableText group-[.sortable-ghost]/media:flex">
                    {t('drop_here', 'Drop here')}
                  </div>
                  <DragHandleIcon className="dragging absolute inset-s-[-9px] top-[-9px] z-20 cursor-move rounded-full bg-newBgColorInner p-[2px] opacity-0 shadow-menu transition-opacity group-hover/media:opacity-100 group-focus-within/media:opacity-100 [@media(hover:none)]:opacity-100" />
                  <RemoveBadge
                    label={t(
                      photoOnly ? 'remove_photo_number' : 'remove_media_number',
                      photoOnly
                        ? 'Remove photo {{number}}'
                        : 'Remove media {{number}}',
                      { number: index + 1 }
                    )}
                    data-composer-media-remove
                    onClick={() => removeMedia(index)}
                    className="absolute inset-e-[-9px] top-[-9px] z-20 opacity-0 group-hover/media:opacity-100 group-focus-within/media:opacity-100 [@media(hover:none)]:opacity-100"
                  />
                  <KebabMenu
                    insideLink
                    ariaLabel={t(
                      photoOnly ? 'photo_actions_number' : 'media_actions_number',
                      photoOnly
                        ? 'Photo {{number}} actions'
                        : 'Media {{number}} actions',
                      { number: index + 1 }
                    )}
                    className="absolute bottom-[-5px] end-[-5px] z-30 opacity-0 transition-opacity group-hover/media:opacity-100 group-focus-within/media:opacity-100 [@media(hover:none)]:opacity-100"
                    triggerClassName="bg-newBgColorInner text-textColor shadow-menu"
                    triggerDataAttributes={{ 'data-composer-media-settings': '' }}
                    items={[
                      ...(index > 0
                        ? [{ label: t('move_left', 'Move left'), onClick: () => moveMedia(index, index - 1) }]
                        : []),
                      ...(index < value.length - 1
                        ? [{ label: t('move_right', 'Move right'), onClick: () => moveMedia(index, index + 1) }]
                        : []),
                      ...(index > 0
                        ? [{ label: t('make_it_the_cover', 'Make it the cover'), onClick: () => moveMedia(index, 0) }]
                        : []),
                      { label: t('edit_in_designer', 'Edit in Designer'), onClick: () => openDesigner(media) },
                      { label: t('media_settings', 'Media Settings'), onClick: () => openMediaSettings(index) },
                      { label: t('remove', 'Remove'), onClick: () => removeMedia(index), danger: true },
                    ]}
                  />
                </div>
              ))}
            </ReactSortable>
          )}
          {pendingMedia.map((pending) => (
            <div
              key={pending.key}
              className="relative flex h-[72px] w-[72px] items-center justify-center rounded-[7px] border-2 border-dashed border-newTableBorder"
              title={t('importing', 'Importing…')}
              data-composer-pending-media
            >
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-textColor border-t-transparent" />
              <RemoveBadge
                label={t('cancel_import', 'Cancel import')}
                onClick={clearPending(pending.key)}
                className="absolute inset-e-[-7px] top-[-7px] z-20"
              />
            </div>
          ))}
        </div>
        {dragging && (
          <div className="px-[12px] text-[12px] text-newTableText" aria-live="polite">
            {t(
              photoOnly
                ? 'moving_photo_to_position'
                : 'moving_media_to_position',
              photoOnly
                ? 'Moving photo {{from}} to position {{to}}'
                : 'Moving media {{from}} to position {{to}}',
              {
                from: dragging.from + 1,
                to: dragging.to + 1,
              }
            )}
          </div>
        )}
        {removedMedia && (
          <div className="mx-[12px] mb-[8px] flex items-center justify-between rounded-[6px] bg-newSettings px-[10px] py-[7px] text-[12px] text-textColor" role="status">
            <span>
              {t(
                removedMedia.photoOnly ? 'photo_removed' : 'media_removed',
                removedMedia.photoOnly ? 'Photo removed' : 'Media removed'
              )}
            </span>
            <Button secondary onClick={undoRemove}>
              {t('undo', 'Undo')}
            </Button>
          </div>
        )}
        <div className="flex flex-nowrap items-center gap-[8px] px-[12px] border-t border-newColColor w-full b1 text-textColor overflow-x-auto scrollbar-none">
          {!mediaNotAvailable && (
            <div className="flex flex-nowrap shrink-0 py-[10px] b2 items-center gap-[4px]">
              <button
                type="button"
                onClick={mediaPicker.open}
                aria-label={t('insert_media', 'Insert Media')}
                data-composer-media-picker
                className="cursor-pointer h-[30px] rounded-[6px] justify-center items-center flex bg-newColColor px-[8px]"
              >
                <div className="flex gap-[8px] items-center">
                  <div>
                    <InsertMediaIcon />
                  </div>
                  <div className="text-[10px] font-[600] maxMedia:hidden block">
                    {t('insert_media', 'Insert Media')}
                  </div>
                </div>
              </button>
              {!!user?.tier && (
                <ToolbarDropdown
                  label={t('ai_tools', 'AI')}
                  icon={<SparkleIcon />}
                >
                  <MenuItem nested label={t('ai_image', 'AI Image')}>
                    <AiImage
                      value={text}
                      onChange={changeMedia}
                      disabled={!operationAvailable('image')}
                    />
                  </MenuItem>
                  <MenuItem nested label={t('ai_video', 'AI Video')}>
                    <AiVideo
                      value={text}
                      onChange={changeMedia}
                      disabled={!operationAvailable('video')}
                    />
                  </MenuItem>
                  <MenuItem nested label={t('content_tools', 'Content Tools')}>
                    <AiContentTools
                      value={text}
                      onInsert={onContentToolsInsert}
                    />
                  </MenuItem>
                  <MenuItem nested label={t('best_time', 'Best Time to Post')}>
                    <AiBestTime />
                  </MenuItem>
                  <MenuItem nested label={t('prompt_library', 'Prompt Library')}>
                    <AiPromptLibraryInsert />
                  </MenuItem>
                  <MenuItem nested label={t('ai_search', 'AI Search')}>
                    <AiSearch />
                  </MenuItem>
                  <MenuItem
                    nested
                    label={t('suggest_while_typing', 'Suggest while I type')}
                  >
                    <InlineSuggestToggle />
                  </MenuItem>
                </ToolbarDropdown>
              )}
            </div>
          )}
          {!mediaNotAvailable && (!!toolBar || !!information) && (
            <div className="text-newColColor h-full flex items-center">
              <VerticalDividerIcon />
            </div>
          )}
          {!!toolBar && (
            <div className="flex flex-nowrap shrink-0 py-[10px] b2 items-center gap-[4px]">
              {toolBar}
            </div>
          )}
          {information && (
            <div className="flex-1 justify-end flex py-[10px] b2 items-center gap-[4px]">
              {information}
            </div>
          )}
        </div>
      </div>
      {mediaPicker.element}
      <div className="text-[12px] text-dangerText">{error}</div>
    </>
  );
};
export const FileComponent: FC<{
  label: string;
  description: string;
  value?: {
    path: string;
    id: string;
  };
  name: string;
  onChange: (event: {
    target: {
      name: string;
      value?: {
        id: string;
        path: string;
      };
    };
  }) => void;
  type?: 'image' | 'video' | 'audio';
  width?: number;
  height?: number;
}> = (props) => {
  const t = useT();

  const { name, type, label, description, onChange, value, width, height } =
    props;
  const permissions = usePermissions();
  const fetch = useFetch();
  const toaster = useToaster();
  const modals = useModals();
  const mediaDirectory = useMediaDirectory();

  const changeMedia = useCallback(
    (m: { path: string; id: string; thumbnail?: string }[]) => {
      onChange({
        target: {
          name,
          value: m[0],
        },
      });
    },
    [name, onChange]
  );

  const showDesignModal = useCallback(() => {
    if (!permissions.hasPermission('media', 'read')) return;
    modals.openModal({
      title: t('media_editor', 'Media Editor'),
      askClose: false,
      closeOnEscape: true,
      fullScreen: true,
      size: 'calc(100% - 80px)',
      height: 'calc(100% - 80px)',
      children: (close) => (
        <Designer
          width={width}
          height={height}
          setMedia={changeMedia}
          closeModal={close}
        />
      ),
    });
  }, [t, permissions, width, height, modals, changeMedia]);

  // `requireFile` does the stock import that used to be re-implemented here.
  const mediaPicker = useMediaPicker({
    title: t('select_x_file', 'Select {{type}} file', {
      type: type || t('media_noun_image', 'image'),
    }),
    kinds: type ? [type === 'audio' ? 'audio' : type === 'video' ? 'video' : 'image'] : undefined,
    requireFile: true,
    onSelect: (item: MediaSelectorItem) => {
      if (item.fileId) changeMedia([{ id: item.fileId, path: item.url }]);
    },
  });

  const clearMedia = useCallback(() => {
    onChange({
      target: {
        name,
        value: undefined,
      },
    });
  }, [name, onChange]);
  return (
    <div className="flex flex-col gap-[8px]">
      <div className="text-[14px]">{label}</div>
      <div className="text-[12px]">{description}</div>
      {!!value && (
        <div className="my-[20px] w-[200px] h-[200px] border-2 border-newTableBorder">
          {type === 'audio' ||
          hasExtension(value.path, 'mp3', 'wav', 'ogg', 'm4a') ? (
            // eslint-disable-next-line jsx-a11y/media-has-caption -- User-uploaded media preview; captions are not available.
            <audio
              controls
              className="w-full h-full"
              src={mediaDirectory.set(value.path)}
            />
          ) : type === 'video' || hasExtension(value.path, 'mp4') ? (
            // eslint-disable-next-line jsx-a11y/media-has-caption -- User-uploaded media preview; captions are not available.
            <video
              controls
              className="w-full h-full object-cover"
              src={mediaDirectory.set(value.path)}
            />
          ) : (
            <button
              type="button"
              aria-label={t('open_media_preview', 'Open media preview')}
              className="w-full h-full cursor-pointer"
              onClick={() => window.open(mediaDirectory.set(value.path))}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- Media URLs may point to arbitrary external storage endpoints configured per org; next/image remotePatterns would need dynamic per-org configuration. */}
              <img
                alt={t('media_preview', 'Media preview')}
                className="w-full h-full object-cover"
                src={value.path}
              />
            </button>
          )}
        </div>
      )}
      <div className="flex gap-[5px]">
        <Button onClick={mediaPicker.open}>{t('select', 'Select')}</Button>
        {permissions.hasPermission('media', 'read') && (
          <Button onClick={showDesignModal} className="bg-btnPrimary!">
            {t('editor', 'Editor')}
          </Button>
        )}
        <Button secondary={true} onClick={clearMedia}>
          {t('clear', 'Clear')}
        </Button>
      </div>
      {mediaPicker.element}
    </div>
  );
};
