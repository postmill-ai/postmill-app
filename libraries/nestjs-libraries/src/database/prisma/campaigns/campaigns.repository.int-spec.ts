import { describe, it, expect, inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { CampaignsRepository } from './campaigns.repository';

describe('CampaignsRepository (integration)', () => {
  it('excludes posts on disconnected channels from summary posts', async () => {
    const dbUrl = (inject as unknown as (key: string) => string)('dbUrl');
    const prisma = getTestPrisma(dbUrl);
    const repository = new CampaignsRepository(prisma as unknown as PrismaService);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `campaign-summary-org-${suffix}`;
    const campaignId = `campaign-summary-${suffix}`;
    const liveIntegrationId = `campaign-summary-live-${suffix}`;
    const disconnectedIntegrationId = `campaign-summary-disconnected-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Campaign summary test org' },
      });
      await prisma.campaign.create({
        data: {
          id: campaignId,
          organizationId,
          name: 'Summary test campaign',
          goals: [{ metric: 'followers', target: 100 }],
        },
      });
      await prisma.integration.createMany({
        data: [
          {
            id: liveIntegrationId,
            internalId: `live-${suffix}`,
            organizationId,
            name: 'Live channel',
            providerIdentifier: 'x',
            type: 'social',
            token: 'token',
          },
          {
            id: disconnectedIntegrationId,
            internalId: `disconnected-${suffix}`,
            organizationId,
            name: 'Disconnected channel',
            providerIdentifier: 'x',
            type: 'social',
            token: 'token',
            deletedAt: new Date(),
          },
        ],
      });
      await prisma.post.createMany({
        data: [
          {
            id: `summary-live-post-${suffix}`,
            organizationId,
            campaignId,
            integrationId: liveIntegrationId,
            content: 'Live channel post',
            group: `summary-live-${suffix}`,
            publishDate: new Date(),
            state: 'PUBLISHED',
          },
          {
            id: `summary-disconnected-post-${suffix}`,
            organizationId,
            campaignId,
            integrationId: disconnectedIntegrationId,
            content: 'Disconnected channel post',
            group: `summary-disconnected-${suffix}`,
            publishDate: new Date(),
            state: 'PUBLISHED',
          },
          {
            id: `summary-unlinked-post-${suffix}`,
            organizationId,
            campaignId,
            integrationId: null,
            content: 'Draft with no channel',
            group: `summary-unlinked-${suffix}`,
            publishDate: null,
            state: 'DRAFT',
          },
          {
            id: `summary-deleted-post-${suffix}`,
            organizationId,
            campaignId,
            integrationId: liveIntegrationId,
            content: 'Deleted post',
            group: `summary-deleted-${suffix}`,
            publishDate: new Date(),
            state: 'PUBLISHED',
            deletedAt: new Date(),
          },
        ],
      });

      // The disconnected channel's post row is retained (only the channel is
      // soft-deleted), so the summary query itself must exclude it.
      expect(
        await prisma.post.count({ where: { organizationId, campaignId } })
      ).toBe(4);

      const posts = await repository.getSummaryPosts(organizationId, [campaignId]);

      expect(posts.map((post) => post.id).sort()).toEqual(
        [
          `summary-live-post-${suffix}`,
          `summary-unlinked-post-${suffix}`,
        ].sort()
      );
    } finally {
      await prisma.post.deleteMany({ where: { organizationId } });
      await prisma.integration.deleteMany({ where: { organizationId } });
      await prisma.campaign.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });
});
