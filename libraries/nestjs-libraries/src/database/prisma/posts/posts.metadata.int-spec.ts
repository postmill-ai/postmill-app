import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PostsRepository } from './posts.repository';
import { PostsService } from './posts.service';

describe('PostsRepository metadata (integration)', () => {
  it('changes campaign and root tags without touching published delivery fields', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      {} as any,
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const originalDate = new Date('2024-01-01T09:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: 'metadata-org', name: 'Metadata test org' },
      });
      await prisma.integration.create({
        data: {
          id: 'metadata-integration',
          internalId: 'metadata-integration',
          organizationId: 'metadata-org',
          name: 'Test channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'not-a-real-token',
        },
      });
      await prisma.tags.create({
        data: {
          id: 'metadata-tag',
          orgId: 'metadata-org',
          name: 'Launch',
          color: '#2b5cd3',
        },
      });
      await prisma.post.createMany({
        data: [
          {
            id: 'metadata-published',
            organizationId: 'metadata-org',
            integrationId: 'metadata-integration',
            group: 'metadata-group',
            content: 'Published content',
            image: '[{"id":"media-1"}]',
            publishDate: originalDate,
            state: 'PUBLISHED',
            releaseId: 'release-1',
            releaseURL: 'https://example.com/published',
          },
          {
            id: 'metadata-failed',
            organizationId: 'metadata-org',
            integrationId: 'metadata-integration',
            group: 'metadata-group',
            content: 'Failed content',
            publishDate: originalDate,
            state: 'ERROR',
          },
        ],
      });

      await repository.updatePostMetadata('metadata-org', 'metadata-published', null, [
        'metadata-tag',
      ]);

      const published = await prisma.post.findUniqueOrThrow({
        where: { id: 'metadata-published' },
        include: { tags: true },
      });
      expect(published).toMatchObject({
        campaignId: null,
        content: 'Published content',
        image: '[{"id":"media-1"}]',
        integrationId: 'metadata-integration',
        publishDate: originalDate,
        state: 'PUBLISHED',
        releaseId: 'release-1',
        releaseURL: 'https://example.com/published',
      });
      expect(published.tags).toHaveLength(1);
      expect(published.tags[0].tagId).toBe('metadata-tag');
      expect(
        await prisma.tagsPosts.findMany({ where: { postId: 'metadata-failed' } })
      ).toHaveLength(1);
    } finally {
      await prisma.tagsPosts.deleteMany({ where: { tagId: 'metadata-tag' } });
      await prisma.organization.deleteMany({ where: { id: 'metadata-org' } });
      await prisma.$disconnect();
    }
  });

  it('clears stale campaign approval state when detaching a campaign draft', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      {} as any,
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const approvedAt = new Date('2026-02-01T10:00:00.000Z');
    const clientApprovedAt = new Date('2026-02-02T10:00:00.000Z');
    const clientChangesRequestedAt = new Date('2026-02-03T10:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: 'metadata-detach-org', name: 'Metadata detach test org' },
      });
      await prisma.campaign.create({
        data: {
          id: 'metadata-detach-campaign',
          organizationId: 'metadata-detach-org',
          name: 'Launch',
        },
      });
      await prisma.post.create({
        data: {
          id: 'metadata-detach-draft',
          organizationId: 'metadata-detach-org',
          campaignId: 'metadata-detach-campaign',
          group: 'metadata-detach-group',
          content: 'Draft content',
          state: 'DRAFT',
          approvalStatus: 'pending',
          approvedById: 'user-1',
          approvedAt,
          clientApprovedBy: 'Client One',
          clientApprovedAt,
          clientChangesRequestedBy: 'Client Two',
          clientChangesRequestedAt,
          clientChangeNote: 'Please revise',
        },
      });

      await repository.updatePostMetadata(
        'metadata-detach-org',
        'metadata-detach-draft',
        null
      );

      const detached = await prisma.post.findUniqueOrThrow({
        where: { id: 'metadata-detach-draft' },
      });
      expect(detached).toMatchObject({
        campaignId: null,
        approvalStatus: null,
        approvedById: null,
        approvedAt: null,
        clientApprovedBy: null,
        clientApprovedAt: null,
        clientChangesRequestedBy: null,
        clientChangesRequestedAt: null,
        clientChangeNote: null,
      });
    } finally {
      await prisma.post.deleteMany({
        where: { organizationId: 'metadata-detach-org' },
      });
      await prisma.campaign.deleteMany({
        where: { organizationId: 'metadata-detach-org' },
      });
      await prisma.organization.deleteMany({
        where: { id: 'metadata-detach-org' },
      });
      await prisma.$disconnect();
    }
  });

  it('resets an approved draft moved to another campaign and blocks promotion there', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      {} as any,
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const service = new PostsService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const orgId = 'metadata-move-org';
    const campaignA = 'metadata-move-campaign-a';
    const campaignB = 'metadata-move-campaign-b';
    const postId = 'metadata-move-draft';
    const approvedAt = new Date('2026-02-01T10:00:00.000Z');
    const clientApprovedAt = new Date('2026-02-02T10:00:00.000Z');
    const clientChangesRequestedAt = new Date('2026-02-03T10:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: orgId, name: 'Metadata move test org' },
      });
      await prisma.campaign.createMany({
        data: [
          { id: campaignA, organizationId: orgId, name: 'Campaign A' },
          { id: campaignB, organizationId: orgId, name: 'Campaign B' },
        ],
      });
      await prisma.post.create({
        data: {
          id: postId,
          organizationId: orgId,
          campaignId: campaignA,
          group: 'metadata-move-group',
          content: 'Approved draft content',
          state: 'DRAFT',
          publishDate: new Date('2030-01-01T09:00:00.000Z'),
          approvalStatus: 'approved',
          approvedById: 'user-1',
          approvedAt,
          clientApprovedBy: 'Client One',
          clientApprovedAt,
          clientChangesRequestedBy: 'Client Two',
          clientChangesRequestedAt,
          clientChangeNote: 'Please revise',
        },
      });

      await repository.updatePostMetadata(orgId, postId, campaignB);

      const moved = await prisma.post.findUniqueOrThrow({
        where: { id: postId },
      });
      expect(moved).toMatchObject({
        campaignId: campaignB,
        approvalStatus: 'pending',
        approvedById: null,
        approvedAt: null,
        clientApprovedBy: null,
        clientApprovedAt: null,
        clientChangesRequestedBy: null,
        clientChangesRequestedAt: null,
        clientChangeNote: null,
      });

      await expect(
        service.promoteDrafts(orgId, campaignB, [postId])
      ).resolves.toEqual([
        {
          id: postId,
          status: 'blocked',
          reason: 'Draft must be approved before promotion',
        },
      ]);
      const afterPromotionAttempt = await prisma.post.findUniqueOrThrow({
        where: { id: postId },
      });
      expect(afterPromotionAttempt.state).toBe('DRAFT');
    } finally {
      await prisma.post.deleteMany({ where: { organizationId: orgId } });
      await prisma.campaign.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });

  it('resets campaign approval state when setPostCampaign moves a draft to another campaign', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      {} as any,
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const orgId = 'metadata-set-campaign-org';
    const campaignA = 'metadata-set-campaign-a';
    const campaignB = 'metadata-set-campaign-b';
    const postId = 'metadata-set-campaign-draft';

    try {
      await prisma.organization.create({
        data: { id: orgId, name: 'Metadata set campaign test org' },
      });
      await prisma.campaign.createMany({
        data: [
          { id: campaignA, organizationId: orgId, name: 'Campaign A' },
          { id: campaignB, organizationId: orgId, name: 'Campaign B' },
        ],
      });
      await prisma.post.create({
        data: {
          id: postId,
          organizationId: orgId,
          campaignId: campaignA,
          group: 'metadata-set-campaign-group',
          content: 'Approved draft content',
          state: 'DRAFT',
          approvalStatus: 'approved',
          approvedById: 'user-1',
          approvedAt: new Date('2026-02-01T10:00:00.000Z'),
          clientApprovedBy: 'Client One',
          clientApprovedAt: new Date('2026-02-02T10:00:00.000Z'),
          clientChangeNote: 'Old note',
        },
      });

      await repository.setPostCampaign(postId, orgId, campaignB);

      await expect(
        prisma.post.findUniqueOrThrow({ where: { id: postId } })
      ).resolves.toMatchObject({
        campaignId: campaignB,
        approvalStatus: 'pending',
        approvedById: null,
        approvedAt: null,
        clientApprovedBy: null,
        clientApprovedAt: null,
        clientChangeNote: null,
      });
    } finally {
      await prisma.post.deleteMany({ where: { organizationId: orgId } });
      await prisma.campaign.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });
});
