'use client';

import React, { useCallback } from 'react';
import dynamic from 'next/dynamic';
import { useSWRConfig } from 'swr';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useAddProvider } from '@postmill-ai/frontend/components/launches/add.provider.component';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';

// Lazy — only loaded when "New campaign" is actually chosen (keeps the campaign-modal
// dependency graph out of the global layout bundle).
const CreateEditCampaignModal = dynamic(
  () =>
    import(
      '@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal'
    ).then((m) => m.CreateEditCampaignModal),
  { ssr: false }
);

// Lazy — the CSV bulk-import surface is only pulled in when "Bulk import posts" is chosen.
const BulkImport = dynamic(
  () =>
    import('@postmill-ai/frontend/components/composer/bulk/bulk.import').then(
      (m) => m.BulkImport
    ),
  { ssr: false }
);

// GitHub-style "create" control rows. New post / New design are plain navigations;
// New campaign opens the shared campaign modal; Connect a channel opens the
// add-channel flow. Shared by the header create menu and the narrow-window bottom
// Create sheet.
const createMenuRow =
  'w-full flex items-center gap-[10px] px-[14px] py-[8px] text-textColor hover:bg-boxHover text-start';
const createMenuLabel = 'text-[13px]';

const useCreateActions = () => {
  const t = useT();
  const modals = useModals();
  const { mutate } = useSWRConfig();
  const addChannel = useAddProvider(() => mutate('/integrations'), false);

  const openCampaign = useCallback(() => {
    modals.openModal({
      title: t('new_campaign', 'New campaign'),
      withCloseButton: true,
      children: (
        <CreateEditCampaignModal
          editing={null}
          onDone={modals.closeAll}
        />
      ),
    });
  }, [modals, t]);

  const openBulkImport = useCallback(() => {
    modals.openModal({
      title: t('bulk_import', 'Bulk import posts'),
      withCloseButton: true,
      children: <BulkImport />,
    });
  }, [modals, t]);

  return { openCampaign, openChannel: addChannel, openBulkImport };
};

export const useCreateMenuGates = () => {
  const permissions = usePermissions();
  const canCreatePosts =
    !permissions.isResolved || permissions.hasPermission('posts', 'create');
  const canCreateMedia =
    !permissions.isResolved || permissions.hasPermission('media', 'create');
  const canCreateChannels =
    !permissions.isResolved || permissions.hasPermission('channels', 'create');

  return {
    canCreatePosts,
    canCreateMedia,
    canCreateChannels,
    canCreateAny: canCreatePosts || canCreateMedia || canCreateChannels,
  };
};

// The create actions as menu rows for the top-bar "+" dropdown. `onSelect` closes
// the menu after any action.
export const CreateMenuItems: React.FC<{
  onSelect?: () => void;
}> = ({ onSelect }) => {
  const t = useT();
  const { canCreatePosts, canCreateMedia, canCreateChannels } =
    useCreateMenuGates();
  const { openCampaign, openChannel, openBulkImport } = useCreateActions();
  return (
    <>
      {canCreatePosts && (
        <a
          href="/posts/post"
          role="menuitem"
          onClick={onSelect}
          className={createMenuRow}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
          </svg>
          <span className={createMenuLabel}>{t('new_post', 'New post')}</span>
        </a>
      )}
      {canCreateMedia && (
        <a
          href="/media/designer"
          role="menuitem"
          onClick={onSelect}
          className={createMenuRow}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <circle cx="9" cy="9" r="2" />
            <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
          </svg>
          <span className={createMenuLabel}>
            {t('new_design', 'New design')}
          </span>
        </a>
      )}
      {canCreatePosts && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onSelect?.();
            openCampaign();
          }}
          className={createMenuRow}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m3 11 18-5v12L3 14v-3Z" />
            <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
          </svg>
          <span className={createMenuLabel}>
            {t('new_campaign', 'New campaign')}
          </span>
        </button>
      )}
      {canCreateChannels && (canCreatePosts || canCreateMedia) && (
        <div
          role="separator"
          className="my-[4px] border-t border-newTableBorder"
        />
      )}
      {canCreatePosts && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onSelect?.();
            openBulkImport();
          }}
          className={createMenuRow}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M14 3v4a1 1 0 0 0 1 1h4" />
            <path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2Z" />
            <path d="M12 18v-6" />
            <path d="m9 15 3 3 3-3" />
          </svg>
          <span className={createMenuLabel}>
            {t('bulk_import', 'Bulk import posts')}
          </span>
        </button>
      )}
      {canCreateChannels && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onSelect?.();
            openChannel();
          }}
          className={createMenuRow}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="16" />
            <line x1="8" y1="12" x2="16" y2="12" />
          </svg>
          <span className={createMenuLabel}>
            {t('new_channel', 'Connect a channel')}
          </span>
        </button>
      )}
    </>
  );
};
