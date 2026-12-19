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

  it('releases an incomplete copy claim and its partial rows for a same-key retry', async () => {
    const dbUrl = (inject as unknown as (key: string) => string)('dbUrl');
    const prisma = getTestPrisma(dbUrl);
    const repository = new CampaignsRepository(prisma as unknown as PrismaService);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `campaign-copy-org-${suffix}`;
    const campaignId = `campaign-copy-${suffix}`;
    const retryCampaignId = `campaign-copy-retry-${suffix}`;
    const postId = `campaign-copy-post-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Campaign copy release test org' },
      });
      await prisma.campaign.create({
        data: {
          id: campaignId,
          organizationId,
          name: 'Partial copy',
          copyIdempotencyKey: `fingerprint-${suffix}`,
          createdAt: new Date(Date.now() - 60_000),
        },
      });
      await prisma.post.create({
        data: {
          id: postId,
          organizationId,
          campaignId,
          content: 'Partial draft',
          group: `copy-group-${suffix}`,
          state: 'DRAFT',
          publishDate: null,
        },
      });
      await prisma.campaignItem.create({
        data: {
          campaignId,
          organizationId,
          entityType: 'FILE',
          entityId: `file-${suffix}`,
        },
      });

      // A live claim is not released by stale-claim recovery.
      await expect(
        repository.releaseIncompleteCopy(
          campaignId,
          organizationId,
          new Date(Date.now() - 30 * 60 * 1000)
        )
      ).resolves.toBe(false);
      expect(
        (await prisma.post.findUnique({ where: { id: postId } }))?.deletedAt
      ).toBeNull();

      // While live, the claim is owned by this request.
      await expect(
        repository.findActiveCopyClaim(
          campaignId,
          organizationId,
          `fingerprint-${suffix}`
        )
      ).resolves.toEqual({ id: campaignId });

      // Once stale, the claim is released along with its partial drafts/tags.
      await expect(
        repository.releaseIncompleteCopy(campaignId, organizationId, new Date())
      ).resolves.toBe(true);

      const released = await prisma.campaign.findUnique({ where: { id: campaignId } });
      expect(released?.copyIdempotencyKey).toBeNull();
      expect(released?.deletedAt).not.toBeNull();
      expect(
        (await prisma.post.findUnique({ where: { id: postId } }))?.deletedAt
      ).not.toBeNull();
      expect(await prisma.campaignItem.count({ where: { campaignId } })).toBe(0);

      // Fencing: the original request can neither still own the claim nor mark
      // the released campaign complete.
      await expect(
        repository.findActiveCopyClaim(
          campaignId,
          organizationId,
          `fingerprint-${suffix}`
        )
      ).resolves.toBeNull();
      await expect(
        repository.markCopyCompleted(
          campaignId,
          organizationId,
          `fingerprint-${suffix}`
        )
      ).resolves.toBe(false);
      expect(
        (await prisma.campaign.findUnique({ where: { id: campaignId } }))
          ?.copyCompletedAt
      ).toBeNull();

      // A post written into the released campaign after the reclaim is swept
      // by the abandoned-artifact cleanup instead of staying live.
      const racedPostId = `campaign-copy-raced-post-${suffix}`;
      await prisma.post.create({
        data: {
          id: racedPostId,
          organizationId,
          campaignId,
          content: 'Raced draft',
          group: `raced-copy-group-${suffix}`,
          state: 'DRAFT',
          publishDate: null,
        },
      });
      await expect(
        repository.discardAbandonedCopyArtifacts(campaignId, organizationId)
      ).resolves.toBe(true);
      expect(
        (await prisma.post.findUnique({ where: { id: racedPostId } }))?.deletedAt
      ).not.toBeNull();

      // The unique index no longer blocks a same-key retry.
      await expect(
        prisma.campaign.create({
          data: {
            id: retryCampaignId,
            organizationId,
            name: 'Retry copy',
            copyIdempotencyKey: `fingerprint-${suffix}`,
          },
        })
      ).resolves.toMatchObject({ id: retryCampaignId });
    } finally {
      await prisma.campaignItem.deleteMany({ where: { organizationId } });
      await prisma.post.deleteMany({ where: { organizationId } });
      await prisma.campaign.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });
});
