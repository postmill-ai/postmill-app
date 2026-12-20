import type { Campaign } from '@postmill-ai/frontend/components/campaigns/campaign-types';

const CAMPAIGN_CATALOG_PAGE_SIZE = 100;

type CampaignCatalogFetch = (url: string) => Promise<Response>;
type CampaignCatalogError = (response: Response) => Campaign[] | Promise<Campaign[]>;

export const loadCampaignCatalog = async (
  fetch: CampaignCatalogFetch,
  onError: CampaignCatalogError
): Promise<Campaign[]> => {
  const campaigns: Campaign[] = [];

  for (let cursor = 0; ; cursor += CAMPAIGN_CATALOG_PAGE_SIZE) {
    const response = await fetch(
      `/campaigns?limit=${CAMPAIGN_CATALOG_PAGE_SIZE}&cursor=${cursor}`
    );
    if (!response.ok) return onError(response);

    const page = (await response.json()) as Campaign[];
    campaigns.push(...page);
    if (page.length < CAMPAIGN_CATALOG_PAGE_SIZE) return campaigns;
  }
};
