'use client';

import React from 'react';
import clsx from 'clsx';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { useCalendar } from './context';
import { NO_CAMPAIGN_FILTER } from './model';

const DRAFT_FILTER = '__draft__';

export const CalendarLegend = () => {
  const t = useT();
  const {
    campaigns,
    campaignFilter,
    setCampaignFilter,
    listState,
    setListState,
  } = useCalendar();

  const items = [
    {
      key: DRAFT_FILTER,
      label: t('draft', 'Draft'),
      icon: <span className="h-[10px] w-[10px] rounded-[3px] border border-dashed border-priorityMedium" />,
    },
    {
      key: NO_CAMPAIGN_FILTER,
      label: t('no_campaign', 'No campaign'),
      icon: <span className="h-[10px] w-[10px] rounded-[3px] border border-dashed border-newTableText" />,
    },
    ...campaigns.map((campaign) => ({
      key: campaign.id,
      label: campaign.name,
      icon: (
        <span
          className="h-[10px] w-[10px] rounded-[3px] border border-newTableBorder"
          style={{ backgroundColor: campaign.color || undefined }}
        />
      ),
    })),
  ];

  const activeCampaign = campaignFilter.length === 1 ? campaignFilter[0] : undefined;
  const activeKey =
    activeCampaign || (listState === 'draft' ? DRAFT_FILTER : undefined);

  return (
    <OverflowTabs
      items={items}
      activeKey={activeKey}
      semantics="toolbar"
      variant="pill"
      ariaLabel={t('calendar_filters', 'Calendar filters')}
      listAriaLabel={t('calendar_legend', 'Calendar legend')}
      className="mt-[8px] shrink-0"
      onSelect={(key) => {
        if (key === DRAFT_FILTER) {
          setListState(listState === 'draft' ? 'all' : 'draft');
          return;
        }
        setCampaignFilter(activeCampaign === key ? [] : [key]);
      }}
      renderItem={(item, { slotProps }) => {
        const active =
          item.key === DRAFT_FILTER
            ? listState === 'draft'
            : activeCampaign === item.key;
        return (
          <button
            key={item.key}
            type="button"
            aria-pressed={active}
            onClick={() => {
              if (item.key === DRAFT_FILTER) {
                setListState(listState === 'draft' ? 'all' : 'draft');
              } else {
                setCampaignFilter(activeCampaign === item.key ? [] : [item.key]);
              }
            }}
            {...slotProps}
            className={clsx(
              'flex items-center gap-[7px] shrink-0 max-w-[160px] rounded-full border px-[12px] py-[6px] text-[12px] font-medium whitespace-nowrap transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimaryAccent',
              slotProps.className,
              active
                ? 'border-btnPrimary bg-btnPrimary/10 text-textColor'
                : 'border-newTableBorder bg-transparent text-newTableText hover:text-textColor'
            )}
          >
            {item.icon}
            <span className="min-w-0 truncate" title={item.label as string}>
              {item.label}
            </span>
          </button>
        );
      }}
    />
  );
};
