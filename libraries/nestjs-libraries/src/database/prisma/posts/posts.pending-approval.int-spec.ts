import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PostsRepository } from './posts.repository';

describe('PostsRepository pending approval queries (integration)', () => {
  const orgId = 'pending-approval-org';
  const otherOrgId = 'pending-approval-other-org';
  const campaignId = 'pending-approval-campaign';
  const deletedCampaignId = 'pending-approval-deleted-campaign';
  const liveIntegrationId = 'pending-approval-live-integration';
  const deletedIntegrationId = 'pending-approval-deleted-integration';

  function makeRepository() {
    const prisma = getTestPrisma(inject('dbUrl'));
    return {
      prisma,
      repository: new PostsRepository(
        new PrismaRepository<'post'>(prisma as unknown as PrismaService),
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any
      ),
    };
  }

  async function clear(prisma: ReturnType<typeof getTestPrisma>) {
    await prisma.post.deleteMany({
      where: { organizationId: { in: [orgId, otherOrgId] } },
    });
    await prisma.campaign.deleteMany({
      where: { organizationId: { in: [orgId, otherOrgId] } },
    });
    await prisma.integration.deleteMany({
      where: { organizationId: { in: [orgId, otherOrgId] } },
    });
    await prisma.organization.deleteMany({
      where: { id: { in: [orgId, otherOrgId] } },
    });
  }

  it('counts and lists campaign drafts with no stored approval status as pending', async () => {
    const { prisma, repository } = makeRepository();

    try {
      await clear(prisma);
      await prisma.organization.createMany({
        data: [
          { id: orgId, name: 'Pending approval test' },
          { id: otherOrgId, name: 'Other org' },
        ],
      });
      await prisma.campaign.createMany({
        data: [
          { id: campaignId, organizationId: orgId, name: 'Launch' },
          {
            id: deletedCampaignId,
            organizationId: orgId,
            name: 'Deleted campaign',
            deletedAt: new Date(),
          },
        ],
      });
      await prisma.integration.createMany({
        data: [
          {
            id: liveIntegrationId,
            internalId: liveIntegrationId,
            organizationId: orgId,
            name: 'Live channel',
            providerIdentifier: 'x',
            type: 'social',
            token: 'not-a-real-token',
          },
          {
            id: deletedIntegrationId,
            internalId: deletedIntegrationId,
            organizationId: orgId,
            name: 'Removed channel',
            providerIdentifier: 'x',
            type: 'social',
            token: 'not-a-real-token',
            deletedAt: new Date(),
          },
        ],
      });

      const base = {
        organizationId: orgId,
        campaignId,
        content: 'Draft',
        state: 'DRAFT' as const,
        group: 'pending-approval-group',
      };
      // Oldest first so the list order is deterministic.
      await prisma.post.createMany({
        data: [
          {
            ...base,
            id: 'pending-campaign-draft',
            integrationId: liveIntegrationId,
            approvalStatus: 'pending',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          },
          {
            ...base,
            id: 'unset-campaign-draft',
            integrationId: liveIntegrationId,
            approvalStatus: null,
            createdAt: new Date('2026-01-02T00:00:00.000Z'),
          },
          {
            ...base,
            id: 'unset-channelless-campaign-draft',
            integrationId: null,
            approvalStatus: null,
            createdAt: new Date('2026-01-03T00:00:00.000Z'),
          },
          // Excluded: a plain (non-campaign) draft has no approval flow.
          {
            ...base,
            id: 'unset-plain-draft',
            campaignId: null,
            integrationId: liveIntegrationId,
            approvalStatus: null,
            createdAt: new Date('2026-01-04T00:00:00.000Z'),
          },
          // Excluded: detaching a campaign draft leaves a stale pending status;
          // a non-campaign draft still has no approval flow.
          {
            ...base,
            id: 'stale-pending-plain-draft',
            campaignId: null,
            integrationId: liveIntegrationId,
            approvalStatus: 'pending',
            createdAt: new Date('2026-01-04T01:00:00.000Z'),
          },
          // Excluded: already decided.
          {
            ...base,
            id: 'approved-campaign-draft',
            integrationId: liveIntegrationId,
            approvalStatus: 'approved',
            createdAt: new Date('2026-01-05T00:00:00.000Z'),
          },
          {
            ...base,
            id: 'rejected-campaign-draft',
            integrationId: liveIntegrationId,
            approvalStatus: 'rejected',
            createdAt: new Date('2026-01-06T00:00:00.000Z'),
          },
          // Excluded: its channel was deleted, so it is unreachable.
          {
            ...base,
            id: 'deleted-channel-campaign-draft',
            integrationId: deletedIntegrationId,
            approvalStatus: 'pending',
            createdAt: new Date('2026-01-07T00:00:00.000Z'),
          },
          // Excluded: its campaign was soft-deleted, so /campaigns cannot
          // list or action it.
          {
            ...base,
            id: 'deleted-campaign-pending-draft',
            campaignId: deletedCampaignId,
            integrationId: liveIntegrationId,
            approvalStatus: 'pending',
            createdAt: new Date('2026-01-07T01:00:00.000Z'),
          },
          {
            ...base,
            id: 'deleted-campaign-unset-draft',
            campaignId: deletedCampaignId,
            integrationId: liveIntegrationId,
            approvalStatus: null,
            createdAt: new Date('2026-01-07T02:00:00.000Z'),
          },
        ],
      });
      // Excluded: another tenant's draft must never leak in.
      await prisma.post.create({
        data: {
          ...base,
          id: 'other-org-campaign-draft',
          organizationId: otherOrgId,
          campaignId: null,
          integrationId: null,
          approvalStatus: 'pending',
          createdAt: new Date('2026-01-08T00:00:00.000Z'),
        },
      });

      expect(await repository.getPendingApprovalPostCount(orgId)).toBe(3);

      const posts = await repository.getPendingApprovalPosts(orgId, 10);
      expect(posts.map((post) => post.id)).toEqual([
        'pending-campaign-draft',
        'unset-campaign-draft',
        'unset-channelless-campaign-draft',
      ]);
      expect(posts[1].campaign).toEqual({ id: campaignId, name: 'Launch' });
    } finally {
      await clear(prisma);
      await prisma.$disconnect();
    }
  });
});
