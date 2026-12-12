'use client';

import { FC } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { CampaignChannelsSection } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-channels-section';
import { CampaignTemplatesSection } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-templates-section';
import { TaggedItemsPanels } from '@postmill-ai/frontend/components/campaigns/dashboard/tagged-items-panels';
import { CampaignSettingsSection } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-dashboard-navigation';

export const CampaignSettings: FC<{
  campaignId: string;
  dashboard: any;
  section: CampaignSettingsSection;
  onSectionChange: (section: CampaignSettingsSection) => void;
  onMutate: () => void;
}> = ({ campaignId, dashboard, section, onSectionChange, onMutate }) => {
  const t = useT();
  const sections: { key: CampaignSettingsSection; label: string }[] = [
    { key: 'channels', label: t('channels', 'Channels') },
    { key: 'templates', label: t('post_templates', 'Post Templates') },
    { key: 'items', label: t('tagged_items', 'Tagged Items') },
  ];

  return (
    <div className="flex flex-col gap-[16px]">
      <OverflowTabs
        items={sections}
        activeKey={section}
        onSelect={(key) => onSectionChange(key as CampaignSettingsSection)}
        variant="pill"
        semantics="tabs"
        ariaLabel={t('more_settings', 'More settings')}
        listAriaLabel={t('campaign_settings', 'Campaign settings')}
      />
      {section === 'channels' && (
        <CampaignChannelsSection
          campaignId={campaignId}
          channels={dashboard.channels || []}
          onMutate={onMutate}
        />
      )}
      {section === 'templates' && (
        <CampaignTemplatesSection
          campaignId={campaignId}
          templates={dashboard.itemPanels?.set || []}
          onMutate={onMutate}
        />
      )}
      {section === 'items' && (
        <TaggedItemsPanels
          campaignId={campaignId}
          items={dashboard.itemPanels || {}}
          onMutate={onMutate}
        />
      )}
    </div>
  );
};
