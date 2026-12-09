import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PostsRepository } from './posts.repository';

const repo = <T extends keyof PrismaService>(prisma: PrismaService, _model: T) =>
  new PrismaRepository<T>(prisma);

describe('post pause publishing predicates (integration)', () => {
  it('excludes paused organizations and held posts from recovery and atomic claims', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as unknown as PrismaService;
    const repository = new PostsRepository(
      repo(prisma, 'post'),
      repo(prisma, 'popularPosts'),
      repo(prisma, 'comments'),
      repo(prisma, 'tags'),
      repo(prisma, 'tagsPosts'),
      repo(prisma, 'errors'),
      repo(prisma, 'socialComment'),
      repo(prisma, 'postCommentRead'),
      new PrismaTransaction(prisma)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const ids = {
      pausedOrg: `pause-org-${suffix}`,
      heldOrg: `held-org-${suffix}`,
      normalOrg: `normal-org-${suffix}`,
      pausedIntegration: `pause-int-${suffix}`,
      heldIntegration: `held-int-${suffix}`,
      normalIntegration: `normal-int-${suffix}`,
      pausedPost: `pause-post-${suffix}`,
      heldPost: `held-post-${suffix}`,
      normalPost: `normal-post-${suffix}`,
    };

    try {
      await prisma.organization.createMany({
        data: [
          { id: ids.pausedOrg, name: 'Paused', pausedAt: new Date() },
          { id: ids.heldOrg, name: 'Held' },
          { id: ids.normalOrg, name: 'Normal' },
        ],
      });
      await prisma.integration.createMany({
        data: [
          {
            id: ids.pausedIntegration,
            organizationId: ids.pausedOrg,
            internalId: ids.pausedIntegration,
            name: 'Paused channel',
            providerIdentifier: 'x',
            type: 'x',
            token: 'not-a-real-token',
          },
          {
            id: ids.heldIntegration,
            organizationId: ids.heldOrg,
            internalId: ids.heldIntegration,
            name: 'Held channel',
            providerIdentifier: 'x',
            type: 'x',
            token: 'not-a-real-token',
          },
          {
            id: ids.normalIntegration,
            organizationId: ids.normalOrg,
            internalId: ids.normalIntegration,
            name: 'Normal channel',
            providerIdentifier: 'x',
            type: 'x',
            token: 'not-a-real-token',
          },
        ],
      });
      const publishDate = new Date(Date.now() - 4 * 60 * 60 * 1000);
      await prisma.post.createMany({
        data: [
          {
            id: ids.pausedPost,
            organizationId: ids.pausedOrg,
            integrationId: ids.pausedIntegration,
            publishDate,
            content: 'Paused',
            group: ids.pausedPost,
          },
          {
            id: ids.heldPost,
            organizationId: ids.heldOrg,
            integrationId: ids.heldIntegration,
            publishDate,
            content: 'Held',
            group: ids.heldPost,
            pausedAt: new Date(),
          },
          {
            id: ids.normalPost,
            organizationId: ids.normalOrg,
            integrationId: ids.normalIntegration,
            publishDate,
            content: 'Normal',
            group: ids.normalPost,
          },
        ],
      });

      const recovered = await repository.searchForMissingThreeHoursPosts();
      expect(recovered.map((post) => post.id)).toContain(ids.normalPost);
      expect(recovered.map((post) => post.id)).not.toContain(ids.pausedPost);
      expect(recovered.map((post) => post.id)).not.toContain(ids.heldPost);

      await expect(repository.claimForPublish(ids.pausedPost, ids.pausedOrg)).resolves.toBe(0);
      await expect(repository.claimForPublish(ids.heldPost, ids.heldOrg)).resolves.toBe(0);
      await expect(repository.claimForPublish(ids.normalPost, ids.normalOrg)).resolves.toBe(1);
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: [ids.pausedOrg, ids.heldOrg, ids.normalOrg] } },
      });
      await prisma.$disconnect();
    }
  });
});
