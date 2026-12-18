import { describe, expect, it } from 'vitest';
import { OrgImportService } from './org-import.service';

const service = new OrgImportService(
  {} as any,
  {} as any,
  {} as any,
  {} as any,
  {} as any,
  {} as any,
  {} as any,
  {} as any,
  {} as any,
);

describe('OrgImportService calendar shares', () => {
  it.each([
    {
      scope: 'CAMPAIGN',
      campaignId: 'source-campaign',
      brandId: null,
      expectedCampaignId: 'destination-campaign',
      expectedBrandId: null,
      expectedScopeKey: 'campaign:destination-campaign',
    },
    {
      scope: 'BRAND',
      campaignId: null,
      brandId: 'source-brand',
      expectedCampaignId: null,
      expectedBrandId: 'destination-brand',
      expectedScopeKey: 'brand:destination-brand',
    },
    {
      scope: 'ALL',
      campaignId: null,
      brandId: null,
      expectedCampaignId: null,
      expectedBrandId: null,
      expectedScopeKey: 'all',
    },
  ])('recomputes the $scope scope key from remapped relations', ({
    scope,
    campaignId,
    brandId,
    expectedCampaignId,
    expectedBrandId,
    expectedScopeKey,
  }) => {
    const maps = {
      organizationId: 'destination-org',
      ids: {
        CalendarShare: new Map([[`source-share-${scope}`, `destination-share-${scope}`]]),
        Campaign: new Map([['source-campaign', 'destination-campaign']]),
        AIBrandProfile: new Map([['source-brand', 'destination-brand']]),
      },
      users: new Map(),
      files: new Map(),
      paths: new Map(),
    } as any;
    const source = {
      id: `source-share-${scope}`,
      organizationId: 'source-org',
      scope,
      scopeKey: campaignId ? `campaign:${campaignId}` : brandId ? `brand:${brandId}` : 'all',
      campaignId,
      brandId,
      token: `source-token-${scope}`,
      enabled: true,
      approvalsEnabled: false,
      expiresAt: '2027-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const row = (service as any)._mapRow('CalendarShare', source, maps, new Map());

    expect(row).toMatchObject({
      id: `destination-share-${scope}`,
      organizationId: 'destination-org',
      scopeKey: expectedScopeKey,
      campaignId: expectedCampaignId,
      brandId: expectedBrandId,
    });
  });
});
