'use client';

import { FC, useCallback, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import { useModals, areYouSure } from '@postmill-ai/frontend/components/layout/new-modal';
import { Button } from '@postmill-ai/react/form/button';
import dayjs from 'dayjs';
import { Composer } from '@postmill-ai/frontend/components/composer/composer';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { CloseModalButton } from '@postmill-ai/frontend/components/shared/close-modal-button';
import {
  FilePreviewModal,
} from '@postmill-ai/frontend/components/files/file-preview-modal';
import type { FileItem } from '@postmill-ai/frontend/components/files/file-manager';
import { useCampaignFiles } from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { ErrorState } from '@postmill-ai/frontend/components/analytics/kit/states';

const formatDate = (d: string, format: string) => {
  try {
    return dayjs(d).format(format);
  } catch {
    return '';
  }
};

const fileSize = (bytes: number, t: (key: string, fallback: string, vars?: Record<string, any>) => string) => {
  if (!bytes) return '';
  if (bytes < 1024) return t('file_size_bytes', '{{size}} B', { size: bytes });
  if (bytes < 1024 * 1024)
    return t('file_size_kb', '{{size}} KB', { size: (bytes / 1024).toFixed(0) });
  return t('file_size_mb', '{{size}} MB', { size: (bytes / (1024 * 1024)).toFixed(1) });
};

const FileTile: FC<{
  file: FileItem;
  onOpen: () => void;
  onRemove: () => void;
  removing: boolean;
  canRemove?: boolean;
  t: (key: string, fallback: string) => string;
}> = ({ file, onOpen, onRemove, removing, canRemove = true, t }) => {
  const mediaDirectory = useMediaDirectory();
  const [broken, setBroken] = useState(false);
  const isVideo = hasExtension(file.path, 'mp4', 'mov', 'webm');
  const isAudio = hasExtension(file.path, 'mp3', 'wav', 'ogg', 'm4a');
  // Prefer a still thumbnail (works as a video poster too); fall back to the
  // raw image path for images, and to the <video> first frame for videos.
  const thumb = file.thumbnail
    ? mediaDirectory.set(file.thumbnail)
    : !isVideo && !isAudio
    ? mediaDirectory.set(file.path)
    : '';
  const thumbRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const img = thumbRef.current;
    if (!img) return;
    const onError = () => setBroken(true);
    img.addEventListener('error', onError);
    return () => img.removeEventListener('error', onError);
  }, [thumb]);

  return (
    <div className="group relative rounded-[8px] border border-newTableBorder bg-newBgColorInner overflow-hidden hover:border-btnPrimary/50 transition-colors">
      <button
        type="button"
        onClick={onOpen}
        className="block w-full text-start"
        aria-label={file.originalName || file.name}
      >
        <div className="w-full aspect-square overflow-hidden bg-newBgColor flex items-center justify-center text-newTableText">
          {isAudio ? (
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 18V5l12-2v13" />
              <circle cx="6" cy="18" r="3" />
              <circle cx="18" cy="16" r="3" />
            </svg>
          ) : thumb && !broken ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              ref={thumbRef}
              src={thumb}
              alt={file.alt || file.name}
              className="w-full h-full object-cover"
              loading="lazy"
            />
          ) : isVideo && !broken ? (
            <video
              src={mediaDirectory.set(file.path)}
              className="w-full h-full object-cover"
              muted
              preload="metadata"
              aria-label={file.alt || file.name}
            />
          ) : (
            // Graceful placeholder for a missing/unrenderable source.
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="9" cy="9" r="2" />
              <path d="M21 15l-5-5L5 21" />
            </svg>
          )}
        </div>
        <div className="px-[8px] py-[6px]">
          <div
            className="text-[12px] text-textColor truncate"
            title={file.originalName || file.name}
          >
            {file.originalName || file.name}
          </div>
          <div className="text-[10px] text-newTableText truncate">
            {formatDate(file.createdAt, t('campaign_file_date_format', 'MMM D, YYYY'))}
            {file.fileSize ? ` · ${fileSize(file.fileSize, t)}` : ''}
          </div>
        </div>
      </button>
      {canRemove && (
        <button
          type="button"
          disabled={removing}
          onClick={onRemove}
          aria-label={t('remove_from_campaign', 'Remove from campaign')}
          className="absolute top-[6px] inset-e-[6px] w-[22px] h-[22px] rounded-full bg-black/60 text-white text-[13px] flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black hover:bg-red-500 transition-all disabled:opacity-40"
        >
          ×
        </button>
      )}
    </div>
  );
};

// The preview is stored in the modal store, so it must read permissions live
// rather than snapshotting the callbacks/props at open time. This keeps an
// optimistically opened preview read-only once GET /settings/roles/me resolves
// to a role without create/update access.
const CampaignFilePreview: FC<{
  file: FileItem;
  onNewPostDraft: (file: FileItem) => void;
  onRemoveFromCampaign: (file: FileItem) => void;
}> = ({ file, onNewPostDraft, onRemoveFromCampaign }) => {
  const permissions = usePermissions();
  const canCreate = !permissions.isResolved || permissions.hasPermission('posts', 'create');
  const canUpdate = !permissions.isResolved || permissions.hasPermission('posts', 'update');
  return (
    <FilePreviewModal
      file={file}
      onNewPostDraft={canCreate ? onNewPostDraft : undefined}
      onRemoveFromCampaign={canUpdate ? onRemoveFromCampaign : undefined}
    />
  );
};

// Dedicated Files section — the campaign's tagged files rendered /files-style
// (thumbnails + details), with a preview modal that can open the file in a new
// post draft or in the Designer.
export const CampaignFilesSection: FC<{
  campaignId: string;
  onMutate: () => void;
}> = ({ campaignId, onMutate }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const modal = useModals();
  const permissions = usePermissions();
  const canCreate = !permissions.isResolved || permissions.hasPermission('posts', 'create');
  const canUpdate = !permissions.isResolved || permissions.hasPermission('posts', 'update');
  const canCreateRef = useRef(canCreate);
  const canUpdateRef = useRef(canUpdate);
  useEffect(() => {
    canCreateRef.current = canCreate;
    canUpdateRef.current = canUpdate;
  }, [canCreate, canUpdate]);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const { data: files, error, isLoading, mutate: mutateFiles } = useCampaignFiles(campaignId);

  const { data: integrations } = useSWR<Integrations[]>(
    '/integrations/list',
    async () => {
      const r = await fetch('/integrations/list');
      if (!r.ok) throw new Error(t('failed_to_load_channels', 'Failed to load channels'));
      return (await r.json()).integrations;
    },
    { revalidateOnFocus: false }
  );

  const refresh = useCallback(() => {
    mutateFiles();
    onMutate();
  }, [mutateFiles, onMutate]);

  const remove = useCallback(
    async (fileId: string) => {
      if (!canUpdateRef.current || removingId) return;
      setRemovingId(fileId);
      try {
        const r = await fetch(`/campaigns/${campaignId}/items/file/${fileId}`, {
          method: 'DELETE',
        });
        // 404 means the tag is already gone; refresh to drop the stale row.
        if (r.status === 404) {
          refresh();
          toaster.show(t('failed_to_untag_item', 'Failed to remove file'), 'warning');
          return;
        }
        if (!r.ok) throw new Error();
        toaster.show(t('item_untagged', 'File removed'), 'success');
        refresh();
      } catch {
        toaster.show(t('failed_to_untag_item', 'Failed to remove file'), 'warning');
      } finally {
        setRemovingId(null);
      }
    },
    [campaignId, fetch, refresh, removingId, t, toaster]
  );

  // Danger action from the preview: confirm, then untag from the campaign.
  // `remove` refreshes the grid (and dashboard count) on success.
  const confirmRemoveFromCampaign = useCallback(
    async (file: FileItem) => {
      if (!canUpdateRef.current) return;
      const ok = await areYouSure({
        title: t('remove_from_campaign', 'Remove from campaign'),
        description: t(
          'remove_file_from_campaign_desc',
          'This removes the file from this campaign. It stays in your media library.'
        ),
        approveLabel: t('remove', 'Remove'),
        cancelLabel: t('cancel', 'Cancel'),
        approveDanger: true,
      });
      if (!ok || !canUpdateRef.current) return;
      modal.closeAll(); // close the preview
      await remove(file.id);
    },
    [remove, modal, t]
  );

  // Open the composer on a fresh draft with this file preloaded, scoped to the
  // campaign (mirrors tagged-items-panels' openTemplate handoff).
  const openNewPostDraft = useCallback(
    (file: FileItem) => {
      if (!canCreateRef.current) return;
      useLaunchStore.getState().setCampaignId(campaignId);
      const close = () => {
        useLaunchStore.getState().setCampaignId(null);
        modal.closeAll();
      };
      modal.openModal({
        withCloseButton: false,
        fullScreen: true,
        removeLayout: true,
        size: '100%',
        height: '100%',
        children: (
          <div className="relative w-full h-full">
            <CloseModalButton onClick={close} />
            <Composer
              campaignId={campaignId}
              integrations={integrations || []}
              allIntegrations={integrations || []}
              onlyValues={[
                { content: '', id: 'new', image: [{ id: file.id, path: file.path }] },
              ]}
              reopenModal={() => undefined}
              mutate={onMutate}
              customClose={close}
              padding="p-0"
            />
          </div>
        ),
      });
    },
    [campaignId, integrations, modal, onMutate]
  );

  const openPreview = useCallback(
    (file: FileItem) => {
      modal.openModal({
        title: '',
        closeOnClickOutside: true,
        closeOnEscape: true,
        withCloseButton: true,
        // Responsive + centered; never wider than the viewport (was overflowing
        // on mobile). size + height together enable the manager's centering.
        size: 'min(760px, calc(100vw - 24px))',
        height: 'auto',
        children: (
          <CampaignFilePreview
            file={file}
            onNewPostDraft={openNewPostDraft}
            onRemoveFromCampaign={confirmRemoveFromCampaign}
          />
        ),
      });
    },
    [modal, openNewPostDraft, confirmRemoveFromCampaign]
  );

  // Replaces a bespoke upload-only modal. Attaching an existing file (or a
  // stock image) wasn't possible before — only freshly uploaded ones were.
  // `requireFile` guarantees the fileId the campaign item needs.
  const filesPicker = useMediaPicker({
    title: t('add_files_to_campaign', 'Add files to campaign'),
    multiple: true,
    requireFile: true,
    getConfirmLabel: (count) => count === 0
      ? t('add_to_campaign', 'Add to campaign')
      : t('add_to_campaign_count', 'Add {{count}} to campaign', { count }),
    onConfirm: async (items) => {
      if (!canUpdateRef.current) return;
      const ids = items.map((i) => i.fileId).filter(Boolean) as string[];
      if (ids.length === 0) return;
      // A network failure in one request must not abort the batch: other
      // attachments may already have succeeded, so settle every request,
      // refresh the grid, surface the partial failure, and report only the
      // confirmed ids for usage tracking.
      const results = await Promise.allSettled(
        ids.map(async (entityId) => {
          const r = await fetch(`/campaigns/${campaignId}/items`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ entityType: 'file', entityId }),
          });
          return r.ok;
        })
      );
      const succeededIds = ids.filter((_, index) => {
        const result = results[index];
        return result.status === 'fulfilled' && result.value;
      });
      const failed = ids.length - succeededIds.length;
      if (failed > 0) {
        // Partial success must not read as success — the old modal showed a
        // per-file Attached/Failed list, so silence here would be a regression.
        toaster.show(
          t('files_attached_partial', '{{count}} of {{total}} files could not be attached', {
            count: failed,
            total: ids.length,
          }),
          'warning'
        );
      }
      refresh();
      return succeededIds;
    },
  });

  const { isOpen: pickerIsOpen, close: closePicker } = filesPicker;
  useEffect(() => {
    if (!canUpdate && pickerIsOpen) {
      closePicker();
    }
  }, [canUpdate, pickerIsOpen, closePicker]);

  const count = files?.length ?? 0;

  return (
    <div className="p-[16px] border border-newTableBorder rounded-[12px] bg-newBgColor">
      <div className="flex items-center justify-between mb-[12px]">
        <div className="flex items-center gap-[8px]">
          <h3 className="text-[16px] font-semibold text-textColor">{t('files', 'Files')}</h3>
          {count > 0 && (
            <span className="text-[12px] text-newTableText">({count})</span>
          )}
        </div>
        {canUpdate && (
          <Button onClick={filesPicker.open} className="h-[32px]! px-[12px]! text-[13px]">
            {t('add_files', 'Add files')}
          </Button>
        )}
        {filesPicker.element}
      </div>

      {isLoading ? (
        <div className="text-[13px] text-newTableText text-center py-[24px]">
          {t('loading', 'Loading')}
        </div>
      ) : error && !files ? (
        <ErrorState
          title={t('failed_to_load_campaign_files', 'Failed to load campaign files')}
          onRetry={() => mutateFiles()}
        />
      ) : count === 0 ? (
        <div className="text-[13px] text-newTableText text-center py-[24px]">
          {canUpdate
            ? t('no_tagged_files', 'No files yet. Click Add files to attach files to this campaign.')
            : t('no_files_found', 'No files found')}
        </div>
      ) : (
        <div
          className={clsx(
            'grid gap-[8px]',
            'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6'
          )}
        >
          {files!.map((file) => (
            <FileTile
              key={file.id}
              file={file}
              onOpen={() => openPreview(file)}
              onRemove={() => remove(file.id)}
              canRemove={canUpdate}
              removing={removingId === file.id}
              t={t}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export default CampaignFilesSection;
