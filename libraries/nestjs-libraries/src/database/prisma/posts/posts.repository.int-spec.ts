import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PostsRepository } from './posts.repository';

describe('PostsRepository changeDate (integration)', () => {
  it('preserves a published row on schedule and changes only its date on update', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const originalDate = new Date('2030-01-01T09:00:00.000Z');
    const updatedDate = new Date('2030-01-02T10:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: 'posts-change-date-org', name: 'Posts change date test' },
      });
      await prisma.integration.create({
        data: {
          id: 'posts-change-date-integration',
          internalId: 'posts-change-date-integration',
          organizationId: 'posts-change-date-org',
          name: 'Test channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'not-a-real-token',
        },
      });
      await prisma.post.create({
        data: {
          id: 'posts-change-date-post',
          organizationId: 'posts-change-date-org',
          integrationId: 'posts-change-date-integration',
          group: 'posts-change-date-group',
          content: 'Published content',
          publishDate: originalDate,
          state: 'PUBLISHED',
          releaseId: 'release-1',
          releaseURL: 'https://example.com/published-post',
        },
      });

      await expect(
        repository.changeDate(
          'posts-change-date-org',
          'posts-change-date-post',
          updatedDate.toISOString(),
          false,
          'schedule'
        )
      ).rejects.toMatchObject({ code: 'P2025' });

      expect(
        await prisma.post.findUniqueOrThrow({
          where: { id: 'posts-change-date-post' },
        })
      ).toMatchObject({
        publishDate: originalDate,
        state: 'PUBLISHED',
        releaseId: 'release-1',
        releaseURL: 'https://example.com/published-post',
      });

      // Defense-in-depth: a caller that knows the row is published may still
      // reach changeDate with action 'schedule'; it must only move the date.
      await repository.changeDate(
        'posts-change-date-org',
        'posts-change-date-post',
        updatedDate.toISOString(),
        false,
        'schedule',
        true
      );

      expect(
        await prisma.post.findUniqueOrThrow({
          where: { id: 'posts-change-date-post' },
        })
      ).toMatchObject({
        publishDate: updatedDate,
        state: 'PUBLISHED',
        releaseId: 'release-1',
        releaseURL: 'https://example.com/published-post',
      });

      await repository.changeDate(
        'posts-change-date-org',
        'posts-change-date-post',
        updatedDate.toISOString(),
        false,
        'update'
      );

      expect(
        await prisma.post.findUniqueOrThrow({
          where: { id: 'posts-change-date-post' },
        })
      ).toMatchObject({
        publishDate: updatedDate,
        state: 'PUBLISHED',
        releaseId: 'release-1',
        releaseURL: 'https://example.com/published-post',
      });
    } finally {
      await prisma.post.deleteMany({
        where: { organizationId: 'posts-change-date-org' },
      });
      await prisma.integration.deleteMany({
        where: { organizationId: 'posts-change-date-org' },
      });
      await prisma.organization.deleteMany({
        where: { id: 'posts-change-date-org' },
      });
      await prisma.$disconnect();
    }
  });

  it('refuses to schedule a publishing row and keeps its state', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const orgId = 'posts-change-date-publishing-org';
    const originalDate = new Date('2030-03-01T09:00:00.000Z');
    const updatedDate = new Date('2030-03-02T10:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: orgId, name: 'Posts publishing change date test' },
      });
      await prisma.integration.create({
        data: {
          id: 'posts-change-date-publishing-integration',
          internalId: 'posts-change-date-publishing-integration',
          organizationId: orgId,
          name: 'Test channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'not-a-real-token',
        },
      });
      await prisma.post.create({
        data: {
          id: 'posts-change-date-publishing-post',
          organizationId: orgId,
          integrationId: 'posts-change-date-publishing-integration',
          group: 'posts-change-date-publishing-group',
          content: 'Publishing content',
          publishDate: originalDate,
          state: 'PUBLISHING',
          releaseId: 'release-1',
          releaseURL: 'https://example.com/publishing-post',
        },
      });

      await expect(
        repository.changeDate(
          orgId,
          'posts-change-date-publishing-post',
          updatedDate.toISOString(),
          false,
          'schedule',
          false
        )
      ).rejects.toMatchObject({ code: 'P2025' });

      expect(
        await prisma.post.findUniqueOrThrow({
          where: { id: 'posts-change-date-publishing-post' },
        })
      ).toMatchObject({
        publishDate: originalDate,
        state: 'PUBLISHING',
        releaseId: 'release-1',
        releaseURL: 'https://example.com/publishing-post',
      });
    } finally {
      await prisma.post.deleteMany({ where: { organizationId: orgId } });
      await prisma.integration.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });
});
