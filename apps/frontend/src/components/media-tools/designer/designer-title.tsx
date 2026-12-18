'use client';

import React, { FC, useCallback, useEffect, useState } from 'react';
import dayjs from 'dayjs';
import i18next from 'i18next';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { dayjsForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { PencilToolIcon } from '@postmill-ai/frontend/components/ui/icons/designer-tools';
import type { DesignerStore } from './designer.store';
import { MoveTemplateModal } from './panels/move-template-modal';
import { collectTemplateFolders, type TemplateFolder } from './panels/template-folders';
import { readErrorMessage } from './read-error-message';

type StoreApi = ReturnType<typeof import('./designer.store').createDesignerStore>;
type DesignFolder = DesignerStore['designFolder'];

interface FileFolderNode {
  id: string;
  name: string;
  parentId: string | null;
  children?: FileFolderNode[];
  _count?: { files?: number; designs?: number; children?: number };
}

const asTemplateFolder = (folder: FileFolderNode): TemplateFolder => ({
  id: folder.id,
  name: folder.name,
  parentId: folder.parentId,
  _count: {
    templates: (folder._count?.files || 0) + (folder._count?.designs || 0),
    children: folder._count?.children || 0,
  },
  children: (folder.children || []).map(asTemplateFolder),
});

export const DesignerTitle: FC<{
  store: StoreApi;
  applyingFilters: boolean;
  onMoveFolder: (folder: DesignFolder) => Promise<boolean>;
}> = ({ store, applyingFilters, onMoveFolder }) => {
  const t = useT();
  const fetch = useFetch();
  const modals = useModals();
  const toaster = useToaster();
  const designName = store((state) => state.designName);
  const designFolder = store((state) => state.designFolder);
  const isDirty = store((state) => state.isDirty);
  const isSaving = store((state) => state.isSaving);
  const saveFailed = store((state) => state.saveFailed);
  const saveRetryPaused = store((state) => state.saveRetryPaused);
  const lastSaved = store((state) => state.lastSaved);
  const currentDesignId = store((state) => state.designId);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [, setRelativeTimeRevision] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setRelativeTimeRevision((value) => value + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const openMoveModal = useCallback(async () => {
    setLoadingFolders(true);
    try {
      const response = await fetch('/files/folders');
      if (!response.ok) {
        throw new Error(
          response.status === 429
            ? t('rate_limited', 'Too many requests. Please slow down and try again in a moment.')
            : await readErrorMessage(response, t('designer_folders_failed', 'Failed to load folders'))
        );
      }
      const data = await response.json().catch(() => null);
      if (!Array.isArray(data)) throw new Error(t('designer_folders_failed', 'Failed to load folders'));
      const folders = (data as FileFolderNode[]).map(asTemplateFolder);
      const flat = collectTemplateFolders(folders);
      modals.openModal({
        title: t('designer_move_to_folder', 'Move to folder'),
        children: (close) => (
          <MoveTemplateModal
            templateName={store.getState().designName}
            folders={folders}
            currentFolderId={store.getState().designFolder?.id || null}
            onCancel={close}
            onMove={async (folderId) => {
              const selected = folderId ? flat.find((folder) => folder.id === folderId) : null;
              const moved = await onMoveFolder(selected ? { id: selected.id, name: selected.name } : null);
              if (moved) close();
              return moved;
            }}
          />
        ),
      });
    } catch (error) {
      toaster.show((error as Error)?.message || t('designer_folders_failed', 'Failed to load folders'), 'warning');
    } finally {
      setLoadingFolders(false);
    }
  }, [fetch, modals, onMoveFolder, store, t, toaster]);

  const saveStatus = applyingFilters
    ? { text: t('designer_applying_filters', 'Applying filters…'), className: 'text-btnPrimaryAccent' }
    : saveFailed
      ? {
          text: saveRetryPaused
            ? t('designer_save_failed_paused', 'Save failed — will retry on next edit')
            : t('designer_save_failed_retrying', 'Save failed — retrying'),
          className: 'text-dangerText',
        }
      : isSaving
        ? { text: t('saving_ellipsis', 'Saving…'), className: 'text-newTextColor/60' }
        : isDirty
          ? { text: t('unsaved_changes', 'Unsaved changes'), className: 'text-priorityMedium' }
          : currentDesignId
            ? {
                text: lastSaved
                  ? t('designer_saved_relative', 'Saved · {{time}}', {
                      time: dayjs().diff(dayjs(lastSaved), 'second') < 45
                        ? t('designer_saved_just_now', 'just now')
                        : dayjsForLanguage(lastSaved, i18next.resolvedLanguage).fromNow(),
                    })
                  : t('saved_status', 'Saved'),
                className: 'text-(--positive)',
              }
            : null;

  const renameTooltip = t('designer_click_to_rename', 'Click to rename');
  const tooltip = designName.length > 32 ? `${designName} — ${renameTooltip}` : renameTooltip;

  return (
    <div className="min-w-[160px] flex-1 overflow-hidden py-0.5 mobile:min-w-0 mobile:py-0">
      <div className="mb-0.5 flex max-w-full items-center gap-1.5 text-[10px] leading-none text-newTableText mobile:hidden">
        <span className="max-w-[180px] truncate" title={designFolder?.name || t('template_folder_unfiled', 'No folder')}>
          {designFolder?.name || t('template_folder_unfiled', 'No folder')}
        </span>
        <button
          type="button"
          disabled={loadingFolders}
          onClick={openMoveModal}
          className="shrink-0 rounded-sm text-btnPrimaryAccent hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent disabled:opacity-50"
        >
          {loadingFolders ? t('loading', 'Loading...') : t('designer_move_to_folder', 'Move to folder')}
        </button>
      </div>
      <div className="flex min-w-0 max-w-full items-center gap-2">
        <div className="group relative min-w-[80px] flex-1 max-w-[min(38vw,420px)] mobile:max-w-[42vw]">
          <span aria-hidden="true" className="block invisible max-w-full truncate whitespace-nowrap px-2 py-1 pe-7 text-[14px] font-semibold">
            {designName || ' '}
          </span>
          <input
            value={designName}
            onChange={(event) => store.getState().renameDesign(event.target.value)}
            aria-label={t('design_name_label', 'Design name')}
            spellCheck={false}
            autoComplete="off"
            title={designName}
            data-tooltip-id="tooltip"
            data-tooltip-content={tooltip}
            className="absolute inset-0 w-full min-w-0 truncate rounded-sm border border-studioBorder/70 bg-transparent px-2 py-1 pe-7 text-[14px] font-semibold text-textColor outline-hidden transition-colors hover:border-studioBorder focus-visible:border-designerAccent focus-visible:ring-2 focus-visible:ring-designerAccent/20"
          />
          <PencilToolIcon
            size={13}
            aria-hidden="true"
            className="pointer-events-none absolute end-2 top-1/2 -translate-y-1/2 text-newTableText opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
          />
        </div>
        {saveStatus && (
          <span role="status" aria-label={t('designer_save_status', 'Design save status')} className={`min-w-0 truncate text-[11px] mobile:text-[10px] xs:hidden ${saveStatus.className}`}>
            {saveStatus.text}
          </span>
        )}
      </div>
    </div>
  );
};
