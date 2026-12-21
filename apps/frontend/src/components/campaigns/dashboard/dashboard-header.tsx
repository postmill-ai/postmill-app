'use client';

import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { Button } from '@postmill-ai/react/form/button';
import Link from 'next/link';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { formatDisplayDate } from '@postmill-ai/frontend/components/launches/helpers/date.display';
import { KebabMenu } from '@postmill-ai/frontend/components/ui/kebab-menu';
import { useCampaignReportDownload } from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
import { CreateEditCampaignModal } from '@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal';
import { CopyCampaignModal } from '@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal';
import type { Campaign } from '@postmill-ai/frontend/components/campaigns/campaign-types';

dayjs.extend(utc);

interface DashboardHeaderProps {
  campaign: Campaign & {
    createdBy?: { id?: string | null; name?: string | null; email?: string | null } | null;
    shareToken?: string | null;
    shareEnabled?: boolean;
  };
  onMutate: () => void;
  onNewPost: () => void;
  newPostLoading?: boolean;
}

const StatusBadge: FC<{ archived: boolean }> = ({ archived }) => {
  const t = useT();
  if (archived) {
    return (
      <span className="text-[11px] bg-newTableText/20 text-newTableText px-[8px] py-[2px] rounded-full">
        {t('archived', 'Archived')}
      </span>
    );
  }
  return (
    <span className="text-[11px] bg-green-500/10 text-green-800 dark:text-green-400 px-[8px] py-[2px] rounded-full">
      {t('active', 'Active')}
    </span>
  );
};

export const DashboardHeader: FC<DashboardHeaderProps> = ({
  campaign,
  onMutate,
  onNewPost,
  newPostLoading,
}) => {
  const fetch = useFetch();
  const toast = useToaster();
  const t = useT();
  const modal = useModals();
  const permissions = usePermissions();
  const canCreate = !permissions.isResolved || permissions.hasPermission('posts', 'create');
  const canUpdate = !permissions.isResolved || permissions.hasPermission('posts', 'update');
  const canDelete = !permissions.isResolved || permissions.hasPermission('posts', 'delete');
  const { download: downloadReport } = useCampaignReportDownload(campaign);
  const [shareEnabled, setShareEnabled] = useState(!!campaign.shareEnabled);
  const [shareToken, setShareToken] = useState(campaign.shareToken || '');
  const [shareBusy, setShareBusy] = useState(false);
  const sharePending = useRef(false);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const publicUrl = useMemo(() => {
    if (!shareEnabled || !shareToken || !origin) return '';
    return `${origin}/share/campaign/${shareToken}`;
  }, [shareEnabled, shareToken, origin]);

  const openEditModal = useCallback(() => {
    modal.openModal({
      title: t('edit_campaign', 'Edit Campaign'),
      withCloseButton: true,
      size: 1080,
      height: 'calc(100dvh - 48px)',
      top: 24,
      children: (
        <CreateEditCampaignModal
          editing={campaign}
          onDone={() => {
            modal.closeAll();
            onMutate();
          }}
        />
      ),
    });
  }, [modal, t, campaign, onMutate]);

  const openCopyModal = useCallback(() => {
    modal.openModal({
      title: t('copy_campaign', 'Copy Campaign'),
      withCloseButton: true,
      children: <CopyCampaignModal campaignId={campaign.id} name={campaign.name} onDone={() => modal.closeAll()} />,
    });
  }, [modal, t, campaign]);

  const archiveCampaign = useCallback(async () => {
    try {
      const res = await fetch(`/campaigns/${campaign.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: !campaign.archived }),
      });
      if (!res.ok) throw new Error('Failed to update campaign');
      toast.show(
        campaign.archived ? t('campaign_unarchived', 'Campaign unarchived') : t('campaign_archived', 'Campaign archived'),
        'success'
      );
      onMutate();
    } catch {
      toast.show(t('action_failed', 'Action failed'), 'warning');
    }
  }, [fetch, toast, t, campaign, onMutate]);

  const removeCampaign = useCallback(async () => {
    if (await deleteDialog(t('are_you_sure_delete_campaign', 'Are you sure you want to delete this campaign?'))) {
      try {
        const res = await fetch(`/campaigns/${campaign.id}`, { method: 'DELETE' });
        if (!res.ok) throw new Error('Failed to delete campaign');
        toast.show(t('campaign_deleted', 'Campaign deleted'), 'success');
        onMutate();
      } catch {
        toast.show(t('action_failed', 'Action failed'), 'warning');
      }
    }
  }, [fetch, toast, t, campaign, onMutate]);

  const shareCampaign = useCallback(async () => {
    // A ref guards against a second click landing before React re-renders the
    // disabled/loading button; two inflight enables would otherwise race.
    if (sharePending.current) return;
    sharePending.current = true;
    setShareBusy(true);
    try {
      const r = await fetch(`/campaigns/${campaign.id}/share`, { method: 'POST' });
      if (!r.ok) {
        toast.show(t('share_failed', 'Failed to create share link'), 'warning');
        return;
      }
      const updated = await r.json();
      setShareEnabled(true);
      setShareToken(updated.shareToken || '');
      onMutate();
      toast.show(t('share_enabled', 'Public share link created'), 'success');
    } catch {
      // A rejected request (offline, DNS, connection reset) must not escape as
      // an unhandled rejection or leave the user without feedback.
      toast.show(t('share_failed', 'Failed to create share link'), 'warning');
    } finally {
      sharePending.current = false;
      setShareBusy(false);
    }
  }, [fetch, toast, t, campaign, onMutate]);

  const deleteShare = useCallback(async () => {
    try {
      const r = await fetch(`/campaigns/${campaign.id}/share`, { method: 'DELETE' });
      if (!r.ok) {
        toast.show(t('share_delete_failed', 'Failed to remove share link'), 'warning');
        return;
      }
      setShareEnabled(false);
      setShareToken('');
      onMutate();
      toast.show(t('share_removed', 'Public share link removed'), 'success');
    } catch {
      toast.show(t('share_delete_failed', 'Failed to remove share link'), 'warning');
    }
  }, [fetch, toast, t, campaign, onMutate]);

  const copyPublicUrl = useCallback(async () => {
    if (!publicUrl) return;
    // navigator.clipboard is undefined on non-HTTPS origins, and writeText can
    // reject when the browser denies permission — report success only after
    // the write actually resolves.
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(publicUrl);
      toast.show(t('link_copied_to_clipboard', 'Link copied to clipboard'), 'success');
    } catch {
      toast.show(
        t('link_copy_manual', 'Could not copy automatically — select the link and copy it manually'),
        'warning'
      );
    }
  }, [publicUrl, toast, t]);

  const createdByName = campaign.createdBy?.name || t('team_member_fallback', 'Team member');
  const createdByElement = campaign.createdBy?.id ? (
    <Link
      href={`/profile/${campaign.createdBy.id}`}
      className="text-btnPrimaryAccent underline"
    >
      {createdByName}
    </Link>
  ) : (
    createdByName
  );

  return (
    // Wide screens: actions sit beside the title instead of on a row of their own.
    <div className="relative flex flex-col lg:flex-row-reverse lg:items-start lg:justify-between gap-[16px] p-[16px] border border-newTableBorder rounded-[12px] bg-newBgColor">
      <div className="flex flex-wrap items-center justify-end gap-[8px] lg:shrink-0">
        {(canUpdate || (shareEnabled && publicUrl)) && (
          <Button
            secondary
            loading={shareBusy}
            onClick={shareEnabled && publicUrl ? copyPublicUrl : shareCampaign}
            className="h-[36px]! px-[12px]! text-[13px]"
          >
            {t('share_report', 'Share report')}
          </Button>
        )}
        {canCreate && (
          <Button
            onClick={onNewPost}
            loading={newPostLoading}
            className="h-[36px]! px-[12px]! text-[13px]"
          >
            <span aria-hidden="true">+&nbsp;</span>
            {t('campaign_new_post', 'New post')}
          </Button>
        )}
        <KebabMenu
          ariaLabel={t('campaign_actions', 'Campaign actions')}
          width={190}
          items={[
            ...(canUpdate ? [{ label: t('edit', 'Edit'), onClick: openEditModal }] : []),
            ...(canCreate ? [{ label: t('copy', 'Copy'), onClick: openCopyModal }] : []),
            { label: t('inbox', 'Inbox'), href: `/replies?campaignId=${campaign.id}` },
            ...(canUpdate
              ? [{ label: campaign.archived ? t('unarchive', 'Unarchive') : t('archive', 'Archive'), onClick: archiveCampaign }]
              : []),
            ...(canUpdate && shareEnabled && publicUrl
              ? [{ label: t('delete_share', 'Delete Share'), onClick: deleteShare }]
              : []),
            { divider: true },
            { label: t('download_csv', 'Download CSV'), onClick: () => downloadReport('csv') },
            { label: t('download_pdf', 'Download PDF'), onClick: () => downloadReport('pdf') },
            { divider: true },
            ...(canDelete
              ? [{ label: t('delete', 'Delete'), onClick: removeCampaign, danger: true }]
              : []),
          ]}
        />
      </div>
      <div className="flex flex-col gap-[12px] min-w-0 lg:flex-1">
        <div className="flex flex-col gap-[8px]">
          <div className="flex items-center gap-[12px]">
            <div
              className="w-[16px] h-[16px] rounded-full border border-newTableBorder"
              style={{ backgroundColor: campaign.color || '#2b5cd3' }}
            />
            <h1 className="text-[24px] font-semibold text-textColor">{campaign.name}</h1>
            <StatusBadge archived={campaign.archived} />
          </div>
          {campaign.description && (
            <p className="text-[13px] text-newTableText">{campaign.description}</p>
          )}
          <div className="flex flex-wrap items-center gap-[12px] text-[12px] text-newTableText">
            {(campaign.startDate || campaign.endDate) && (
              <span>
                {campaign.startDate ? formatDisplayDate(dayjs.utc(campaign.startDate)) : t('no_start_date', 'No start date')}
                {' — '}
                {campaign.endDate ? formatDisplayDate(dayjs.utc(campaign.endDate)) : t('ongoing', 'Ongoing')}
              </span>
            )}
            {campaign.brand && (
              <span>
                {t('brand', 'Brand')}: <Link href={`/brands/${campaign.brand.id}`} className="text-btnPrimaryAccent hover:underline">{campaign.brand.name}</Link>
              </span>
            )}
            {campaign.client && (
              <span>{t('client', 'Client')}: {campaign.client}</span>
            )}
            {campaign.project && (
              <span>{t('project', 'Project')}: {campaign.project}</span>
            )}
            <span>{t('created_by', 'Created by')} {createdByElement}</span>
            <span>{t('created_on', 'Created on')} {formatDisplayDate(dayjs(campaign.createdAt))}</span>
          </div>
          {!!campaign.tags?.length && (
            <div className="flex flex-wrap items-center gap-[6px]">
              {campaign.tags.map((tag) => (
                <span
                  key={tag}
                  className="px-[8px] py-[2px] rounded-full bg-btnPrimary/15 text-btnPrimaryAccent text-[11px]"
                >
                  {tag}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {shareEnabled && publicUrl && (
        <div className="flex flex-col sm:flex-row gap-[8px] items-start sm:items-center p-[12px] bg-newBgColor border border-newTableBorder rounded-[8px]">
          <span className="text-[12px] text-newTableText flex-1 truncate">{publicUrl}</span>
          <Button onClick={copyPublicUrl}>{t('copy_link', 'Copy Link')}</Button>
        </div>
      )}
    </div>
  );
};
