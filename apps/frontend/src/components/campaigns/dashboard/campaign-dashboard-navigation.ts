export const CAMPAIGN_TABS = [
  'overview',
  'posts',
  'files',
  'team-notes',
  'activity',
  'settings',
] as const;

export type CampaignTab = (typeof CAMPAIGN_TABS)[number];
export type CampaignPostFilter =
  | 'all'
  | 'draft'
  | 'in-review'
  | 'scheduled'
  | 'published';
export type CampaignSettingsSection = 'channels' | 'templates' | 'items';

export interface CampaignDashboardLocation {
  tab: CampaignTab;
  postFilter: CampaignPostFilter;
  settingsSection: CampaignSettingsSection;
  redirect?: string;
}

const POST_FILTERS: CampaignPostFilter[] = [
  'all',
  'draft',
  'in-review',
  'scheduled',
  'published',
];
const SETTINGS_SECTIONS: CampaignSettingsSection[] = [
  'channels',
  'templates',
  'items',
];

export const campaignDashboardUrl = (
  campaignId: string,
  tab: CampaignTab,
  options?: {
    postFilter?: CampaignPostFilter;
    settingsSection?: CampaignSettingsSection;
  }
) => {
  const params = new URLSearchParams({ tab });
  if (tab === 'posts' && options?.postFilter && options.postFilter !== 'all') {
    params.set('filter', options.postFilter);
  }
  if (tab === 'settings' && options?.settingsSection) {
    params.set('section', options.settingsSection);
  }
  return `/campaigns/${encodeURIComponent(campaignId)}?${params.toString()}`;
};

export const resolveCampaignDashboardLocation = (
  campaignId: string,
  tabValue?: string | null,
  sectionValue?: string | null,
  filterValue?: string | null
): CampaignDashboardLocation => {
  const legacyTargets: Record<string, string> = {
    channels: campaignDashboardUrl(campaignId, 'settings', {
      settingsSection: 'channels',
    }),
    templates: campaignDashboardUrl(campaignId, 'settings', {
      settingsSection: 'templates',
    }),
    items: campaignDashboardUrl(campaignId, 'settings', {
      settingsSection: 'items',
    }),
    drafts: campaignDashboardUrl(campaignId, 'posts', { postFilter: 'draft' }),
    planning: campaignDashboardUrl(campaignId, 'posts', {
      postFilter: 'in-review',
    }),
    comments: `/replies?campaignId=${encodeURIComponent(campaignId)}`,
  };

  if (tabValue && legacyTargets[tabValue]) {
    return {
      tab: 'overview',
      postFilter: 'all',
      settingsSection: 'channels',
      redirect: legacyTargets[tabValue],
    };
  }

  const tab = CAMPAIGN_TABS.includes(tabValue as CampaignTab)
    ? (tabValue as CampaignTab)
    : 'overview';
  const postFilter = POST_FILTERS.includes(filterValue as CampaignPostFilter)
    ? (filterValue as CampaignPostFilter)
    : 'all';
  const settingsSection = SETTINGS_SECTIONS.includes(
    sectionValue as CampaignSettingsSection
  )
    ? (sectionValue as CampaignSettingsSection)
    : 'channels';

  return { tab, postFilter, settingsSection };
};
