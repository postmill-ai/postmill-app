import { inject } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { SocialCommentsRepository } from './social.comments.repository';

describe('SocialCommentsRepository cursor pagination (integration)', () => {
  it('returns comments tied at a page boundary exactly once', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new SocialCommentsRepository(
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'inboxSavedReply'>(prisma as unknown as PrismaService),
      new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
    );
    const organizationId = randomUUID();
    const integrationId = randomUUID();
    const postId = randomUUID();
    const timestamp = new Date('2026-12-01T12:00:00.000Z');
    const ids = [
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000001',
    ];

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Cursor test org' } });
      await prisma.integration.create({
        data: {
          id: integrationId,
          organizationId,
          internalId: integrationId,
          name: 'Cursor test channel',
          providerIdentifier: 'x',
          type: 'x',
          token: 'not-a-real-token',
        },
      });
      await prisma.post.create({
        data: {
          id: postId,
          organizationId,
          integrationId,
          group: 'cursor-test',
          content: 'Original post',
          publishDate: timestamp,
        },
      });
      await prisma.socialComment.createMany({
        data: ids.map((id, index) => ({
          id,
          organizationId,
          postId,
          integrationId,
          platformCommentId: `platform-${index}`,
          authorId: `author-${index}`,
          authorName: `Author ${index}`,
          content: `Comment ${index}`,
          platformCreatedAt: timestamp,
        })),
      });

      const inboxPage1 = await repository.getInbox(organizationId, 'unused-user', { limit: 2 });
      const inboxPage2 = await repository.getInbox(organizationId, 'unused-user', {
        limit: 2,
        cursor: inboxPage1.nextCursor,
        cursorId: inboxPage1.nextCursorId,
      });

      expect(inboxPage1.comments.map((comment) => comment.id)).toEqual([ids[0], ids[1]]);
      expect(inboxPage1.nextCursorId).toBe(ids[1]);
      expect(inboxPage2.comments.map((comment) => comment.id)).toEqual([ids[2]]);
      expect(inboxPage2.nextCursor).toBeUndefined();
      expect(inboxPage2.nextCursorId).toBeUndefined();

      const postPage1 = await repository.getComments(organizationId, postId, undefined, 2);
      const postPage2 = await repository.getComments(
        organizationId,
        postId,
        timestamp.toISOString(),
        2,
        postPage1[postPage1.length - 1].id,
      );
      expect([...postPage1, ...postPage2].map((comment) => comment.id)).toEqual(ids);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('preserves a reply inserted after the reconciliation snapshot', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new SocialCommentsRepository(
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'inboxSavedReply'>(prisma as unknown as PrismaService),
      new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
    );
    const organizationId = randomUUID();
    const integrationId = randomUUID();
    const postId = randomUUID();

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Reconcile test org' } });
      await prisma.integration.create({
        data: {
          id: integrationId,
          organizationId,
          internalId: integrationId,
          name: 'Reconcile test channel',
          providerIdentifier: 'x',
          type: 'x',
          token: 'not-a-real-token',
        },
      });
      await prisma.post.create({
        data: {
          id: postId,
          organizationId,
          integrationId,
          group: 'reconcile-test',
          content: 'Original post',
          publishDate: new Date('2026-12-01T12:00:00.000Z'),
        },
      });

      const deletedCandidate = await prisma.socialComment.create({
        data: {
          organizationId,
          postId,
          integrationId,
          platformCommentId: 'platform-old',
          authorId: 'author-old',
          authorName: 'Old Author',
          content: 'Removed on the provider',
          platformCreatedAt: new Date('2026-12-01T12:00:00.000Z'),
        },
      });

      // syncComments snapshots before its provider fetch. A reply written while
      // that fetch is in flight must be newer than the snapshot.
      const snapshotAt = new Date();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const concurrentReply = await prisma.socialComment.create({
        data: {
          organizationId,
          postId,
          integrationId,
          platformCommentId: 'platform-reply',
          authorId: 'author-reply',
          authorName: 'Reply Author',
          content: 'Posted while the sync was fetching',
          platformCreatedAt: new Date(),
        },
      });

      const candidates = await repository.getActiveCommentIds(
        postId,
        organizationId,
        snapshotAt,
      );
      expect(candidates.map((comment) => comment.platformCommentId)).toEqual([
        'platform-old',
      ]);

      const result = await repository.softDeleteCommentsByIds(
        [deletedCandidate.id, concurrentReply.id],
        organizationId,
        snapshotAt,
      );
      expect(result.count).toBe(1);

      const rows = await prisma.socialComment.findMany({ where: { postId } });
      expect(rows.find((row) => row.id === deletedCandidate.id)?.deletedAt).toBeInstanceOf(Date);
      expect(rows.find((row) => row.id === concurrentReply.id)?.deletedAt).toBeNull();
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});

describe('SocialCommentsRepository unread counts (integration)', () => {
  it('bases unread on storage time rather than the platform timestamp', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new SocialCommentsRepository(
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'inboxSavedReply'>(prisma as unknown as PrismaService),
      new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
    );
    const organizationId = randomUUID();
    const integrationId = randomUUID();
    const syncedAfterPostId = randomUUID();
    const storedBeforePostId = randomUUID();
    const userId = randomUUID();
    const markedReadAt = new Date('2026-12-01T12:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Unread test org' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: `unread-${userId}@example.test`,
          providerName: 'LOCAL',
        },
      });
      await prisma.integration.create({
        data: {
          id: integrationId,
          organizationId,
          internalId: integrationId,
          name: 'Unread test channel',
          providerIdentifier: 'x',
          type: 'x',
          token: 'not-a-real-token',
        },
      });
      await prisma.post.createMany({
        data: [syncedAfterPostId, storedBeforePostId].map((id) => ({
          id,
          organizationId,
          integrationId,
          group: `unread-${id}`,
          content: 'Original post',
          publishDate: markedReadAt,
        })),
      });
      await repository.upsertReadState(userId, syncedAfterPostId, markedReadAt);
      await repository.upsertReadState(userId, storedBeforePostId, markedReadAt);

      // Posted on the platform before the read mark, but only synced (stored)
      // afterwards — the unread badge must still surface it.
      await prisma.socialComment.create({
        data: {
          organizationId,
          postId: syncedAfterPostId,
          integrationId,
          platformCommentId: 'posted-before-synced-after',
          authorId: 'author-1',
          authorName: 'Author one',
          content: 'Synced after mark read',
          platformCreatedAt: new Date('2026-12-01T11:45:00.000Z'),
          createdAt: new Date('2026-12-01T12:05:00.000Z'),
        },
      });

      // Stored before the user marked the thread read, but with a platform time
      // that looks newer (platform clock ahead of ours): already read.
      await prisma.socialComment.create({
        data: {
          organizationId,
          postId: storedBeforePostId,
          integrationId,
          platformCommentId: 'stored-before-newer-platform-time',
          authorId: 'author-2',
          authorName: 'Author two',
          content: 'Stored before mark read',
          platformCreatedAt: new Date('2026-12-01T12:30:00.000Z'),
          createdAt: new Date('2026-12-01T11:00:00.000Z'),
        },
      });

      expect(
        await repository.getUnreadCount(userId, syncedAfterPostId, organizationId),
      ).toBe(1);
      expect(
        await repository.getUnreadCount(userId, storedBeforePostId, organizationId),
      ).toBe(0);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
