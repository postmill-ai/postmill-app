import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { CampaignItemRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.repository';
import { PostsRepository } from './posts.repository';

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

  it('returns a detached draft to pending approval when attaching it to a campaign', async () => {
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
    const detachedDraft = (id: string) => ({
      id,
      organizationId: 'metadata-attach-org',
      campaignId: null,
      group: `${id}-group`,
      content: 'Detached draft content',
      state: 'DRAFT' as const,
      approvalStatus: 'approved',
      approvedById: 'user-1',
      approvedAt,
      clientApprovedBy: 'Client One',
      clientApprovedAt,
      clientChangesRequestedBy: 'Client Two',
      clientChangesRequestedAt,
      clientChangeNote: 'Requested changes',
    });

    try {
      await prisma.organization.create({
        data: { id: 'metadata-attach-org', name: 'Metadata attach test org' },
      });
      await prisma.campaign.create({
        data: {
          id: 'metadata-attach-campaign',
          organizationId: 'metadata-attach-org',
          name: 'Destination campaign',
        },
      });
      await prisma.post.createMany({
        data: [
          detachedDraft('metadata-attach-draft'),
          detachedDraft('metadata-attach-set-campaign-draft'),
        ],
      });

      await repository.updatePostMetadata(
        'metadata-attach-org',
        'metadata-attach-draft',
        'metadata-attach-campaign'
      );
      await repository.setPostCampaign(
        'metadata-attach-set-campaign-draft',
        'metadata-attach-org',
        'metadata-attach-campaign'
      );

      const attached = await prisma.post.findMany({
        where: {
          id: {
            in: [
              'metadata-attach-draft',
              'metadata-attach-set-campaign-draft',
            ],
          },
        },
      });
      expect(attached).toHaveLength(2);
      for (const draft of attached) {
        expect(draft).toMatchObject({
          campaignId: 'metadata-attach-campaign',
          approvalStatus: 'pending',
          approvedById: null,
          approvedAt: null,
          clientApprovedBy: null,
          clientApprovedAt: null,
          clientChangesRequestedBy: null,
          clientChangesRequestedAt: null,
          clientChangeNote: null,
        });
      }
    } finally {
      await prisma.post.deleteMany({
        where: { organizationId: 'metadata-attach-org' },
      });
      await prisma.campaign.deleteMany({
        where: { organizationId: 'metadata-attach-org' },
      });
      await prisma.organization.deleteMany({
        where: { id: 'metadata-attach-org' },
      });
      await prisma.$disconnect();
    }
  });

  it('only returns draft rows in a mixed-state group to pending when attaching it to a campaign', async () => {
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

    try {
      await prisma.organization.create({
        data: { id: 'metadata-mixed-org', name: 'Metadata mixed test org' },
      });
      await prisma.campaign.create({
        data: {
          id: 'metadata-mixed-campaign',
          organizationId: 'metadata-mixed-org',
          name: 'Destination campaign',
        },
      });
      await prisma.post.createMany({
        data: [
          {
            id: 'metadata-mixed-draft',
            organizationId: 'metadata-mixed-org',
            campaignId: null,
            group: 'metadata-mixed-group-1',
            content: 'Detached draft root',
            state: 'DRAFT',
            approvalStatus: 'approved',
            approvedById: 'user-1',
            approvedAt: new Date('2026-02-01T10:00:00.000Z'),
          },
          {
            id: 'metadata-mixed-queue',
            organizationId: 'metadata-mixed-org',
            campaignId: null,
            group: 'metadata-mixed-group-1',
            content: 'Queued sibling',
            state: 'QUEUE',
            approvalStatus: null,
          },
          {
            id: 'metadata-mixed-queue-root',
            organizationId: 'metadata-mixed-org',
            campaignId: null,
            group: 'metadata-mixed-group-2',
            content: 'Detached queued root',
            state: 'QUEUE',
            approvalStatus: null,
          },
          {
            id: 'metadata-mixed-draft-sibling',
            organizationId: 'metadata-mixed-org',
            campaignId: null,
            group: 'metadata-mixed-group-2',
            content: 'Draft sibling',
            state: 'DRAFT',
            approvalStatus: 'approved',
            approvedById: 'user-2',
            approvedAt: new Date('2026-02-02T10:00:00.000Z'),
          },
        ],
      });

      await repository.updatePostMetadata(
        'metadata-mixed-org',
        'metadata-mixed-draft',
        'metadata-mixed-campaign'
      );
      await repository.updatePostMetadata(
        'metadata-mixed-org',
        'metadata-mixed-queue-root',
        'metadata-mixed-campaign'
      );

      const rows = await prisma.post.findMany({
        where: { organizationId: 'metadata-mixed-org' },
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(rows).toHaveLength(4);
      expect(byId.get('metadata-mixed-draft')).toMatchObject({
        campaignId: 'metadata-mixed-campaign',
        state: 'DRAFT',
        approvalStatus: 'pending',
        approvedById: null,
        approvedAt: null,
      });
      expect(byId.get('metadata-mixed-queue')).toMatchObject({
        campaignId: 'metadata-mixed-campaign',
        state: 'QUEUE',
        approvalStatus: null,
      });
      expect(byId.get('metadata-mixed-queue-root')).toMatchObject({
        campaignId: 'metadata-mixed-campaign',
        state: 'QUEUE',
        approvalStatus: null,
      });
      expect(byId.get('metadata-mixed-draft-sibling')).toMatchObject({
        campaignId: 'metadata-mixed-campaign',
        state: 'DRAFT',
        approvalStatus: 'pending',
        approvedById: null,
        approvedAt: null,
      });
    } finally {
      await prisma.post.deleteMany({
        where: { organizationId: 'metadata-mixed-org' },
      });
      await prisma.campaign.deleteMany({
        where: { organizationId: 'metadata-mixed-org' },
      });
      await prisma.organization.deleteMany({
        where: { id: 'metadata-mixed-org' },
      });
      await prisma.$disconnect();
    }
  });

  it('resets cross-campaign draft members even when the root is already in the destination campaign', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const prismaService = prisma as unknown as PrismaService;
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prismaService),
      {} as any,
      {} as any,
      new PrismaRepository<'tags'>(prismaService),
      new PrismaRepository<'tagsPosts'>(prismaService),
      {} as any,
      {} as any,
      {} as any,
      new PrismaTransaction(prismaService)
    );
    const campaignItemRepository = new CampaignItemRepository(
      new PrismaRepository<'campaignItem'>(prismaService),
      new PrismaRepository<'post'>(prismaService)
    );
    const approvedAt = new Date('2026-02-01T10:00:00.000Z');
    const clientApprovedAt = new Date('2026-02-02T10:00:00.000Z');
    const approvedDraft = (id: string, campaignId: string, group: string) => ({
      id,
      organizationId: 'metadata-mixed-cross-org',
      campaignId,
      group,
      content: 'Approved content',
      state: 'DRAFT' as const,
      approvalStatus: 'approved',
      approvedById: 'user-1',
      approvedAt,
      clientApprovedBy: 'Client One',
      clientApprovedAt,
      clientChangesRequestedBy: 'Client Two',
      clientChangesRequestedAt: clientApprovedAt,
      clientChangeNote: 'Requested changes',
    });
    const clearedApproval = {
      approvalStatus: 'pending',
      approvedById: null,
      approvedAt: null,
      clientApprovedBy: null,
      clientApprovedAt: null,
      clientChangesRequestedBy: null,
      clientChangesRequestedAt: null,
      clientChangeNote: null,
    };
    const preservedApproval = {
      approvalStatus: 'approved',
      approvedById: 'user-1',
      approvedAt,
      clientApprovedBy: 'Client One',
      clientApprovedAt,
      clientChangesRequestedBy: 'Client Two',
      clientChangesRequestedAt: clientApprovedAt,
      clientChangeNote: 'Requested changes',
    };

    try {
      await prisma.organization.create({
        data: {
          id: 'metadata-mixed-cross-org',
          name: 'Metadata mixed campaign test org',
        },
      });
      await prisma.campaign.createMany({
        data: [
          {
            id: 'metadata-mixed-cross-a',
            organizationId: 'metadata-mixed-cross-org',
            name: 'Source campaign',
          },
          {
            id: 'metadata-mixed-cross-b',
            organizationId: 'metadata-mixed-cross-org',
            name: 'Destination campaign',
          },
        ],
      });
      await prisma.post.createMany({
        data: [
          approvedDraft(
            'metadata-mixed-cross-root',
            'metadata-mixed-cross-b',
            'metadata-mixed-cross-group-1'
          ),
          approvedDraft(
            'metadata-mixed-cross-member',
            'metadata-mixed-cross-a',
            'metadata-mixed-cross-group-1'
          ),
          approvedDraft(
            'metadata-mixed-cross-sequence-root',
            'metadata-mixed-cross-a',
            'metadata-mixed-cross-group-2'
          ),
          approvedDraft(
            'metadata-mixed-cross-sequence-member',
            'metadata-mixed-cross-a',
            'metadata-mixed-cross-group-2'
          ),
        ],
      });

      await repository.updatePostMetadata(
        'metadata-mixed-cross-org',
        'metadata-mixed-cross-root',
        'metadata-mixed-cross-b'
      );
      await campaignItemRepository.setPostCampaign(
        'metadata-mixed-cross-org',
        'metadata-mixed-cross-sequence-root',
        'metadata-mixed-cross-b'
      );
      await repository.updatePostMetadata(
        'metadata-mixed-cross-org',
        'metadata-mixed-cross-sequence-root',
        'metadata-mixed-cross-b'
      );

      const rows = await prisma.post.findMany({
        where: { organizationId: 'metadata-mixed-cross-org' },
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(rows).toHaveLength(4);
      expect(byId.get('metadata-mixed-cross-root')).toMatchObject({
        campaignId: 'metadata-mixed-cross-b',
        state: 'DRAFT',
        ...preservedApproval,
      });
      expect(byId.get('metadata-mixed-cross-member')).toMatchObject({
        campaignId: 'metadata-mixed-cross-b',
        state: 'DRAFT',
        ...clearedApproval,
      });
      expect(byId.get('metadata-mixed-cross-sequence-root')).toMatchObject({
        campaignId: 'metadata-mixed-cross-b',
        state: 'DRAFT',
        ...clearedApproval,
      });
      expect(byId.get('metadata-mixed-cross-sequence-member')).toMatchObject({
        campaignId: 'metadata-mixed-cross-b',
        state: 'DRAFT',
        ...clearedApproval,
      });
    } finally {
      await prisma.post.deleteMany({
        where: { organizationId: 'metadata-mixed-cross-org' },
      });
      await prisma.campaign.deleteMany({
        where: { organizationId: 'metadata-mixed-cross-org' },
      });
      await prisma.organization.deleteMany({
        where: { id: 'metadata-mixed-cross-org' },
      });
      await prisma.$disconnect();
    }
  });

  it('returns drafts moved between campaigns to pending approval through every campaign assignment path', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const prismaService = prisma as unknown as PrismaService;
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prismaService),
      {} as any,
      {} as any,
      new PrismaRepository<'tags'>(prismaService),
      new PrismaRepository<'tagsPosts'>(prismaService),
      {} as any,
      {} as any,
      {} as any,
      new PrismaTransaction(prismaService)
    );
    const campaignItemRepository = new CampaignItemRepository(
      new PrismaRepository<'campaignItem'>(prismaService),
      new PrismaRepository<'post'>(prismaService)
    );
    const approvedAt = new Date('2026-02-01T10:00:00.000Z');
    const clientApprovedAt = new Date('2026-02-02T10:00:00.000Z');
    const clientChangesRequestedAt = new Date('2026-02-03T10:00:00.000Z');
    const approvedPost = (
      id: string,
      campaignId: string,
      group: string,
      state: 'DRAFT' | 'QUEUE' = 'DRAFT'
    ) => ({
      id,
      organizationId: 'metadata-move-org',
      campaignId,
      group,
      content: 'Approved content',
      state,
      approvalStatus: 'approved',
      approvedById: 'user-1',
      approvedAt,
      clientApprovedBy: 'Client One',
      clientApprovedAt,
      clientChangesRequestedBy: 'Client Two',
      clientChangesRequestedAt,
      clientChangeNote: 'Requested changes',
    });
    const clearedApproval = {
      approvalStatus: 'pending',
      approvedById: null,
      approvedAt: null,
      clientApprovedBy: null,
      clientApprovedAt: null,
      clientChangesRequestedBy: null,
      clientChangesRequestedAt: null,
      clientChangeNote: null,
    };

    try {
      await prisma.organization.create({
        data: { id: 'metadata-move-org', name: 'Metadata move test org' },
      });
      await prisma.campaign.createMany({
        data: [
          {
            id: 'metadata-move-campaign-a',
            organizationId: 'metadata-move-org',
            name: 'Source campaign',
          },
          {
            id: 'metadata-move-campaign-b',
            organizationId: 'metadata-move-org',
            name: 'Destination campaign',
          },
        ],
      });
      await prisma.post.createMany({
        data: [
          approvedPost(
            'metadata-move-metadata-draft',
            'metadata-move-campaign-a',
            'metadata-move-metadata-group'
          ),
          approvedPost(
            'metadata-move-assignment-draft',
            'metadata-move-campaign-a',
            'metadata-move-assignment-group'
          ),
          approvedPost(
            'metadata-move-tag-draft',
            'metadata-move-campaign-a',
            'metadata-move-tag-group'
          ),
          approvedPost(
            'metadata-move-same-campaign-draft',
            'metadata-move-campaign-b',
            'metadata-move-same-campaign-group'
          ),
          approvedPost(
            'metadata-move-mixed-queue',
            'metadata-move-campaign-a',
            'metadata-move-mixed-group',
            'QUEUE'
          ),
          approvedPost(
            'metadata-move-mixed-draft',
            'metadata-move-campaign-a',
            'metadata-move-mixed-group'
          ),
        ],
      });

      await repository.updatePostMetadata(
        'metadata-move-org',
        'metadata-move-metadata-draft',
        'metadata-move-campaign-b'
      );
      await repository.setPostCampaign(
        'metadata-move-assignment-draft',
        'metadata-move-org',
        'metadata-move-campaign-b'
      );
      await campaignItemRepository.setPostCampaign(
        'metadata-move-org',
        'metadata-move-tag-draft',
        'metadata-move-campaign-b'
      );
      await repository.updatePostMetadata(
        'metadata-move-org',
        'metadata-move-same-campaign-draft',
        'metadata-move-campaign-b'
      );
      await repository.updatePostMetadata(
        'metadata-move-org',
        'metadata-move-mixed-queue',
        'metadata-move-campaign-b'
      );

      const rows = await prisma.post.findMany({
        where: { organizationId: 'metadata-move-org' },
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(rows).toHaveLength(6);

      for (const id of [
        'metadata-move-metadata-draft',
        'metadata-move-assignment-draft',
        'metadata-move-tag-draft',
        'metadata-move-mixed-draft',
      ]) {
        expect(byId.get(id)).toMatchObject({
          campaignId: 'metadata-move-campaign-b',
          state: 'DRAFT',
          ...clearedApproval,
        });
      }
      expect(byId.get('metadata-move-same-campaign-draft')).toMatchObject({
        campaignId: 'metadata-move-campaign-b',
        state: 'DRAFT',
        approvalStatus: 'approved',
        approvedById: 'user-1',
        approvedAt,
        clientApprovedBy: 'Client One',
        clientApprovedAt,
        clientChangesRequestedBy: 'Client Two',
        clientChangesRequestedAt,
        clientChangeNote: 'Requested changes',
      });
      expect(byId.get('metadata-move-mixed-queue')).toMatchObject({
        campaignId: 'metadata-move-campaign-b',
        state: 'QUEUE',
        approvalStatus: 'approved',
        approvedById: 'user-1',
        approvedAt,
        clientApprovedBy: 'Client One',
        clientApprovedAt,
        clientChangesRequestedBy: 'Client Two',
        clientChangesRequestedAt,
        clientChangeNote: 'Requested changes',
      });
    } finally {
      await prisma.post.deleteMany({
        where: { organizationId: 'metadata-move-org' },
      });
      await prisma.campaign.deleteMany({
        where: { organizationId: 'metadata-move-org' },
      });
      await prisma.organization.deleteMany({
        where: { id: 'metadata-move-org' },
      });
      await prisma.$disconnect();
    }
  });
});
