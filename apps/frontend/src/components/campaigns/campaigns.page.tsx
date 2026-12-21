'use client';

import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { mutate as swrMutate } from 'swr';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { Button } from '@postmill-ai/react/form/button';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import dayjs from 'dayjs';
import { CreateEditCampaignModal } from '@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal';
import { CopyCampaignModal } from '@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal';
import { CampaignCard } from '@postmill-ai/frontend/components/campaigns/index/campaign-card';
import { useCampaigns } from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
import {
  CampaignFilterBar,
  DEFAULT_CAMPAIGN_FILTERS,
  type CampaignFilters,
} from '@postmill-ai/frontend/components/campaigns/index/campaign-filter-bar';
import type { Campaign } from '@postmill-ai/frontend/components/campaigns/campaign-types';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { EmptyStateAction } from '@postmill-ai/frontend/components/ui/empty-state-action';
import { FilterIcon, TagIcon } from '@postmill-ai/frontend/components/ui/icons';

const PAGE_SIZE = 25;

export const CampaignsPage: FC = () => {
  const t = useT();
  const fetch = useFetch();
  const modal = useModals();
  const toast = useToaster();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const permissions = usePermissions();
  const canCreate = !permissions.isResolved || permissions.hasPermission('posts', 'create');
  const canUpdate = !permissions.isResolved || permissions.hasPermission('posts', 'update');
  const canDelete = !permissions.isResolved || permissions.hasPermission('posts', 'delete');

  const [filters, setFilters] = useState<CampaignFilters>(DEFAULT_CAMPAIGN_FILTERS);
  const [page, setPage] = useState(0);

  const { data: campaigns, error, isLoading } = useCampaigns({ revalidateOnFocus: true });

  // Full filtered + sorted result set (pagination is applied after).
  const results = useMemo(() => {
    if (!campaigns) return [];
    const { search, status, brandId, client, tags, sort } = filters;
    let list = campaigns.filter((c) => {
      if (status === 'active' && c.archived) return false;
      if (status === 'archived' && !c.archived) return false;
      if (brandId && c.brandId !== brandId) return false;
      if (client && c.client !== client) return false;
      if (tags.length && !tags.every((tag) => c.tags?.includes(tag))) return false;
      if (search) {
        const q = search.toLowerCase();
        const haystack = [
          c.name,
          c.brand?.name,
          c.description,
          c.client,
          c.project,
          ...(c.tags || []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
    const posts = (c: Campaign) => c._count?.posts ?? 0;
    const created = (c: Campaign) => new Date(c.createdAt).getTime();
    list = [...list].sort((a, b) => {
      switch (sort) {
        case 'oldest': return created(a) - created(b);
        case 'name': return a.name.localeCompare(b.name);
        case 'name_desc': return b.name.localeCompare(a.name);
        case 'posts': return posts(b) - posts(a);
        case 'posts_asc': return posts(a) - posts(b);
        default: return created(b) - created(a); // 'created' = newest
      }
    });
    return list;
  }, [campaigns, filters]);

  const totalPages = Math.ceil(results.length / PAGE_SIZE);
  const lastPage = Math.max(0, totalPages - 1);
  // Archiving or deleting can shrink the list while the current page still
  // points past the end. Derive a safe page so the grid never renders an empty
  // slice and the pagination controls stay within range.
  const safePage = Math.min(page, lastPage);

  const filtered = useMemo(
    () => results.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE),
    [results, safePage]
  );

  const openCreateModal = useCallback((campaign?: Campaign) => {
    if ((campaign && !canUpdate) || (!campaign && !canCreate)) return;
    modal.openModal({
      title: campaign ? t('edit_campaign', 'Edit Campaign') : t('new_campaign', 'New Campaign'),
      withCloseButton: true,
      size: 1080,
      height: 'calc(100dvh - 48px)',
      top: 24,
      children: (
        <CreateEditCampaignModal
          editing={campaign || null}
          onDone={modal.closeAll}
        />
      ),
    });
  }, [modal, t, canCreate, canUpdate]);

  // `/campaigns?new=1` is promised by the dashboard header's New Campaign button
  // and the campaigns widget's empty state; without this the param was ignored
  // and both landed on a plain list. Strip it after opening so a refresh or a
  // back-navigation doesn't reopen the modal.
  const newParam = searchParams.get('new');
  const openingNewCampaign = useRef(false);
  useEffect(() => {
    if (newParam !== '1') {
      openingNewCampaign.current = false;
      return;
    }
    if (!permissions.isResolved) return;
    if (openingNewCampaign.current) return;
    openingNewCampaign.current = true;
    openCreateModal();
    router.replace(pathname);
  }, [newParam, openCreateModal, router, pathname, permissions.isResolved]);

  const openCopyModal = useCallback((campaign: Campaign) => {
    if (!canCreate) return;
    modal.openModal({
      title: t('copy_campaign', 'Copy Campaign'),
      withCloseButton: true,
      children: (
        <CopyCampaignModal
          campaignId={campaign.id}
          name={campaign.name}
          onDone={() => {
            modal.closeAll();
            swrMutate('/campaigns');
          }}
        />
      ),
    });
  }, [modal, t, canCreate]);

  const remove = useCallback(async (id: string) => {
    if (!canDelete) return;
    if (await deleteDialog(t('are_you_sure_delete_campaign', 'Are you sure you want to delete this campaign?'))) {
      try {
        const res = await fetch(`/campaigns/${id}`, { method: 'DELETE' });
        // A handled 402/403/429 resolves with the refusal Response; only claim
        // the campaign was deleted after a 2xx. A 429 already gets the shared
        // localized notice from LayoutContext.afterRequest.
        if (!res.ok) {
          if (res.status !== 429) {
            toast.show(
              await readErrorMessage(res, t('failed_to_delete_campaign', 'Failed to delete campaign')),
              'warning'
            );
          }
          return;
        }
        toast.show(t('campaign_deleted', 'Campaign deleted'), 'success');
        swrMutate('/campaigns');
      } catch {
        toast.show(t('action_failed', 'Action failed'), 'warning');
      }
    }
  }, [fetch, toast, t, canDelete]);

  const archiveCampaign = useCallback(async (campaign: Campaign) => {
    if (!canUpdate) return;
    try {
      const res = await fetch(`/campaigns/${campaign.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: !campaign.archived }),
      });
      // A handled 402/403/429 resolves with the refusal Response; don't claim
      // the campaign was archived or revalidate the list when the write failed.
      if (!res.ok) {
        toast.show(await readErrorMessage(res, t('failed_to_update_campaign', 'Failed to update campaign')), 'warning');
        return;
      }
      toast.show(
        campaign.archived ? t('campaign_unarchived', 'Campaign unarchived') : t('campaign_archived', 'Campaign archived'),
        'success',
      );
      swrMutate('/campaigns');
    } catch {
      toast.show(t('action_failed', 'Action failed'), 'warning');
    }
  }, [fetch, toast, t, canUpdate]);

  return (
    <div className="flex-1 min-w-0 flex flex-col p-[20px] mobile:p-[16px] gap-[24px]">
      <div className="flex items-center justify-between gap-[16px]">
        <p className="text-[13px] text-newTableText max-w-[720px]">
          {t(
            'campaigns_subtitle',
            'A campaign keeps everything behind one marketing push in a single place — its posts, channels, files, brand assets, and planning notes. Plan it all together, track how it performs as a whole, hit your goals, and share a polished report with your team or clients.'
          )}
        </p>
        {canCreate && (
          <div className="shrink-0">
            <Button onClick={() => openCreateModal()}>{t('new_campaign', 'New campaign')}</Button>
          </div>
        )}
      </div>

      <CampaignFilterBar
        campaigns={campaigns || []}
        filters={filters}
        onChange={(next) => { setFilters(next); setPage(0); }}
      />

      {error && (
        <div className="text-red-500 text-[13px]">
          {t('campaigns_load_error', 'Failed to load campaigns')}
        </div>
      )}

      {isLoading && (
        <div className="flex items-center justify-center py-[60px] text-newTableText">
          {t('loading', 'Loading')}
        </div>
      )}

      {!isLoading && campaigns && campaigns.length === 0 && (
        <EmptyState
          icon={<TagIcon />}
          title={t('campaigns_empty', 'No campaigns yet')}
          description={t('campaigns_empty_hint', 'Campaigns let you group related posts together to track their collective performance and measure the impact of your marketing initiatives.')}
          action={
            <EmptyStateAction permission={['posts', 'create']} onClick={() => openCreateModal()}>
              {t('create_first_campaign', 'Create your first campaign')}
            </EmptyStateAction>
          }
        />
      )}

      {!isLoading && campaigns && campaigns.length > 0 && results.length === 0 && (
        <EmptyState
          icon={<FilterIcon />}
          title={t('campaigns_no_matches', 'No campaigns match your filters')}
          description={t('empty_state_clear_filters_description', 'Clear the filters to see your content again.')}
          action={
            <EmptyStateAction secondary onClick={() => { setFilters(DEFAULT_CAMPAIGN_FILTERS); setPage(0); }}>
              {t('clear_filters', 'Clear filters')}
            </EmptyStateAction>
          }
        />
      )}

      {!isLoading && campaigns && results.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-[12px]">
          {filtered.map((campaign) => (
            <CampaignCard
              key={campaign.id}
              campaign={campaign}
              onEdit={() => openCreateModal(campaign)}
              onCopy={() => openCopyModal(campaign)}
              onArchive={() => archiveCampaign(campaign)}
              onDelete={() => remove(campaign.id)}
              canEdit={canUpdate}
              canCopy={canCreate}
              canArchive={canUpdate}
              canDelete={canDelete}
            />
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between mt-[16px]">
          <div className="text-[12px] text-newTableText">
            {t('page_of', 'Page {{page}} of {{total}}', { page: String(safePage + 1), total: String(totalPages) })}
          </div>
          <div className="flex gap-[8px]">
            <button
              onClick={() => setPage(Math.max(0, safePage - 1))}
              disabled={safePage === 0}
              className="px-[12px] py-[6px] text-[13px] bg-newBgColor border border-newTableBorder rounded-[8px] disabled:opacity-40"
            >
              {t('previous', 'Previous')}
            </button>
            <button
              onClick={() => setPage(Math.min(totalPages - 1, safePage + 1))}
              disabled={safePage >= totalPages - 1}
              className="px-[12px] py-[6px] text-[13px] bg-newBgColor border border-newTableBorder rounded-[8px] disabled:opacity-40"
            >
              {t('next', 'Next')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
