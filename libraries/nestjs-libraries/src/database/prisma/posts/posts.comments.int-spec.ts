import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PostsRepository } from './posts.repository';
import { PostsService } from './posts.service';

describe('internal post comments (integration)', () => {
  it('loads only org-owned comments and rejects a foreign post', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      {} as any,
      new PrismaRepository<'comments'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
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
      {} as any
    );

    try {
      await prisma.organization.createMany({
        data: [
          { id: 'comments-org-1', name: 'Comments org one' },
          { id: 'comments-org-2', name: 'Comments org two' },
        ],
      });
      await prisma.user.create({
        data: {
          id: 'comments-user-1',
          email: 'comments-user-1@example.test',
          providerName: 'LOCAL',
        },
      });
      await prisma.integration.create({
        data: {
          id: 'comments-integration-1',
          internalId: 'comments-integration-1',
          organizationId: 'comments-org-1',
          name: 'Test channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'not-a-real-token',
        },
      });
      await prisma.post.create({
        data: {
          id: 'comments-post-1',
          organizationId: 'comments-org-1',
          integrationId: 'comments-integration-1',
          group: 'comments-group-1',
          content: 'Post content',
          publishDate: new Date('2030-01-01T09:00:00.000Z'),
        },
      });
      await prisma.comments.createMany({
        data: [
          {
            id: 'comments-comment-1',
            organizationId: 'comments-org-1',
            userId: 'comments-user-1',
            postId: 'comments-post-1',
            content: 'Visible internal note',
          },
          {
            id: 'comments-comment-deleted',
            organizationId: 'comments-org-1',
            userId: 'comments-user-1',
            postId: 'comments-post-1',
            content: 'Deleted internal note',
            deletedAt: new Date(),
          },
        ],
      });

      await expect(service.getComments('comments-org-1', 'comments-post-1')).resolves.toMatchObject([
        { id: 'comments-comment-1', content: 'Visible internal note' },
      ]);
      await expect(service.getComments('comments-org-2', 'comments-post-1')).rejects.toMatchObject({
        status: 400,
        message: 'Post not found',
      });
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: ['comments-org-1', 'comments-org-2'] } },
      });
      await prisma.user.deleteMany({ where: { id: 'comments-user-1' } });
      await prisma.$disconnect();
    }
  });
});
