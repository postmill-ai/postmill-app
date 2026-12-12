import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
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
});
