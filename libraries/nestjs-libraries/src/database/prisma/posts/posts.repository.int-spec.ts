import { inject } from 'vitest';
import { CreationMethod, State } from '@prisma/client';
import type { SocialPublishedPost } from '@postmill-ai/provider-kernel';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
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


describe('PostsRepository published-post imports (integration)', () => {
  it('deduplicates retries and native collisions without overwriting rows or consuming quota', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'popularPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'comments'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'errors'>(prisma as unknown as PrismaService),
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `import-org-${suffix}`;
    const integrationId = `import-integration-${suffix}`;
    const nativeGroup = `native-group-${suffix}`;
    const importedPosts: SocialPublishedPost[] = [
      {
        id: 'release-1',
        url: 'https://example.com/posts/1',
        text: 'first import',
        publishedAt: new Date().toISOString(),
        media: [],
      },
      {
        id: 'release-2',
        url: 'https://example.com/posts/2',
        text: 'second import',
        publishedAt: new Date().toISOString(),
        media: [],
      },
    ];

    try {
      await prisma.$executeRawUnsafe(`
        CREATE UNIQUE INDEX IF NOT EXISTS "Post_integrationId_releaseId_key"
        ON "Post"("integrationId", "releaseId")
        WHERE "releaseId" IS NOT NULL AND "releaseId" <> 'missing'
      `);
      await prisma.organization.create({
        data: { id: organizationId, name: 'Import test org' },
      });
      await prisma.integration.create({
        data: {
          id: integrationId,
          internalId: 'account-1',
          organizationId,
          name: 'Import test channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'not-used-by-this-repository-test',
        },
      });
      await prisma.post.create({
        data: {
          organizationId,
          integrationId,
          content: 'native content',
          publishDate: new Date(),
          group: nativeGroup,
          state: State.PUBLISHED,
          creationMethod: CreationMethod.WEB,
          releaseId: 'native-release',
          releaseURL: 'https://example.com/posts/native',
        },
      });

      const first = await repository.importPublishedPosts(
        organizationId,
        integrationId,
        'x',
        importedPosts,
      );
      expect(first).toEqual({ inserted: 2, skipped: 0 });

      const retry = await repository.importPublishedPosts(
        organizationId,
        integrationId,
        'x',
        importedPosts.map((post) => ({ ...post, text: 'changed on retry' })),
      );
      expect(retry).toEqual({ inserted: 0, skipped: 2 });

      const nativeCollision = await repository.importPublishedPosts(
        organizationId,
        integrationId,
        'x',
        [{
          id: 'native-release',
          url: 'https://example.com/posts/native-new',
          text: 'must not replace native content',
          publishedAt: new Date().toISOString(),
          media: [],
        }],
      );
      expect(nativeCollision).toEqual({ inserted: 0, skipped: 1 });

      const stored = await prisma.post.findMany({
        where: { organizationId },
        orderBy: { content: 'asc' },
      });
      expect(stored).toHaveLength(3);
      expect(stored.find((post) => post.releaseId === 'release-1')).toMatchObject({
        content: 'first import',
        state: State.PUBLISHED,
        creationMethod: CreationMethod.IMPORT,
      });
      expect(stored.find((post) => post.releaseId === 'native-release')).toMatchObject({
        content: 'native content',
        creationMethod: CreationMethod.WEB,
        releaseURL: 'https://example.com/posts/native',
      });

      await expect(prisma.post.create({
        data: {
          organizationId,
          integrationId,
          content: 'direct duplicate',
          publishDate: new Date(),
          group: `duplicate-${suffix}`,
          state: State.PUBLISHED,
          releaseId: 'release-1',
        },
      })).rejects.toMatchObject({ code: 'P2002' });

      await prisma.post.createMany({
        data: [1, 2].map((index) => ({
          organizationId,
          integrationId,
          content: `missing sentinel ${index}`,
          publishDate: new Date(),
          group: `missing-${index}-${suffix}`,
          state: State.DRAFT,
          releaseId: 'missing',
        })),
      });
      expect(await prisma.post.count({
        where: { organizationId, releaseId: 'missing' },
      })).toBe(2);

      await expect(repository.countPostsFromDay(
        organizationId,
        new Date(Date.now() - 24 * 60 * 60 * 1000),
      )).resolves.toBe(1);
    } finally {
      await prisma.post.deleteMany({ where: { organizationId } });
      await prisma.integration.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });
});

describe('PostsRepository unread comments (integration)', () => {
  it('bases unread on storage time rather than the platform timestamp', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      {} as any
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `unread-org-${suffix}`;
    const integrationId = `unread-integration-${suffix}`;
    const syncedAfterPostId = `unread-synced-after-${suffix}`;
    const storedBeforePostId = `unread-stored-before-${suffix}`;
    const userId = `unread-user-${suffix}`;
    const markedReadAt = new Date('2026-12-01T12:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Unread list test' },
      });
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.test`, providerName: 'LOCAL' },
      });
      await prisma.integration.create({
        data: {
          id: integrationId,
          internalId: integrationId,
          organizationId,
          name: 'Test channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'not-a-real-token',
        },
      });
      await prisma.post.createMany({
        data: [syncedAfterPostId, storedBeforePostId].map((id) => ({
          id,
          organizationId,
          integrationId,
          group: `unread-group-${id}`,
          content: 'Original post',
          publishDate: markedReadAt,
        })),
      });
      await prisma.postCommentRead.createMany({
        data: [syncedAfterPostId, storedBeforePostId].map((postId) => ({
          userId,
          postId,
          lastReadAt: markedReadAt,
        })),
      });

      // Posted before mark read but synced (stored) afterwards: unread.
      await prisma.socialComment.create({
        data: {
          organizationId,
          postId: syncedAfterPostId,
          integrationId,
          platformCommentId: `posted-before-synced-after-${suffix}`,
          authorId: 'author-1',
          authorName: 'Author one',
          content: 'Synced after mark read',
          platformCreatedAt: new Date('2026-12-01T11:45:00.000Z'),
          createdAt: new Date('2026-12-01T12:05:00.000Z'),
        },
      });
      // Our own reply never counts as unread.
      await prisma.socialComment.create({
        data: {
          organizationId,
          postId: syncedAfterPostId,
          integrationId,
          platformCommentId: `own-${suffix}`,
          authorId: 'author-2',
          authorName: 'Author two',
          content: 'Our own reply',
          isOwn: true,
          platformCreatedAt: new Date('2026-12-01T12:10:00.000Z'),
          createdAt: new Date('2026-12-01T12:10:00.000Z'),
        },
      });
      // Stored before mark read, newer platform time: already read.
      await prisma.socialComment.create({
        data: {
          organizationId,
          postId: storedBeforePostId,
          integrationId,
          platformCommentId: `stored-before-${suffix}`,
          authorId: 'author-3',
          authorName: 'Author three',
          content: 'Stored before mark read',
          platformCreatedAt: new Date('2026-12-01T12:30:00.000Z'),
          createdAt: new Date('2026-12-01T11:00:00.000Z'),
        },
      });

      const posts: any[] = [{ id: syncedAfterPostId }, { id: storedBeforePostId }];
      await (repository as any)._enrichWithUnreadComments(posts, userId);

      expect(posts[0].unreadComments).toBe(1);
      expect(posts[1].unreadComments).toBe(0);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});

describe('PostsRepository multi-channel group save (integration)', () => {
  it('keeps every channel root and thread child live when all bodies are saved together', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'popularPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'comments'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'errors'>(prisma as unknown as PrismaService),
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `multi-channel-org-${suffix}`;
    const firstIntegrationId = `multi-channel-first-${suffix}`;
    const secondIntegrationId = `multi-channel-second-${suffix}`;
    const oldGroup = `multi-channel-old-group-${suffix}`;
    const publishedAt = new Date('2030-06-01T12:00:00.000Z');

    const makePost = (
      id: string,
      integrationId: string,
      parentPostId: string | null,
      content: string,
    ) => ({
      id,
      organizationId,
      integrationId,
      group: oldGroup,
      parentPostId,
      content,
      publishDate: publishedAt,
      state: State.DRAFT,
      settings: '{}',
      image: '[]',
    });

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Multi-channel group save test' },
      });
      await prisma.integration.createMany({
        data: [firstIntegrationId, secondIntegrationId].map((id) => ({
          id,
          internalId: id,
          organizationId,
          name: id,
          providerIdentifier: 'x',
          type: 'social',
          token: 'not-a-real-token',
        })),
      });
      await prisma.post.createMany({
        data: [
          makePost('root-a', firstIntegrationId, null, 'old a'),
          makePost('child-a', firstIntegrationId, 'root-a', 'old a thread'),
          makePost('root-b', secondIntegrationId, null, 'old b'),
          makePost('child-b', secondIntegrationId, 'root-b', 'old b thread'),
        ],
      });

      await repository.createOrUpdatePostGroup(
        'update',
        organizationId,
        publishedAt.toISOString(),
        [
          {
            integration: { id: firstIntegrationId },
            group: oldGroup,
            settings: { __type: 'x' },
            value: [
              { id: 'root-a', content: 'new a', delay: 0, image: [] },
              { id: 'child-a', content: 'new a thread', delay: 0, image: [] },
            ],
          },
          {
            integration: { id: secondIntegrationId },
            group: oldGroup,
            settings: { __type: 'x' },
            value: [
              { id: 'root-b', content: 'new b', delay: 0, image: [] },
              { id: 'child-b', content: 'new b thread', delay: 0, image: [] },
            ],
          },
        ] as any,
        [],
        CreationMethod.WEB
      );

      const saved = await prisma.post.findMany({
        where: { organizationId },
        orderBy: { id: 'asc' },
      });

      expect(saved).toHaveLength(4);
      expect(saved.every((post) => post.deletedAt === null)).toBe(true);
      expect(new Set(saved.map((post) => post.group))).toEqual(
        new Set([saved[0].group])
      );
      expect(saved[0].group).not.toBe(oldGroup);
      expect(
        saved
          .filter((post) => post.parentPostId === null)
          .map((post) => [post.id, post.integrationId])
          .sort()
      ).toEqual([
        ['root-a', firstIntegrationId],
        ['root-b', secondIntegrationId],
      ]);
      expect(
        Object.fromEntries(saved.map((post) => [post.id, post]))
      ).toMatchObject({
        'root-a': { content: 'new a', parentPostId: null },
        'child-a': { content: 'new a thread', parentPostId: 'root-a' },
        'root-b': { content: 'new b', parentPostId: null },
        'child-b': { content: 'new b thread', parentPostId: 'root-b' },
      });
    } finally {
      await prisma.post.deleteMany({ where: { organizationId } });
      await prisma.integration.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });

  it('keeps a detached channel live when the connected channel saves under a fresh group', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'popularPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'comments'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'errors'>(prisma as unknown as PrismaService),
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `mixed-group-org-${suffix}`;
    const detachedIntegrationId = `mixed-group-detached-${suffix}`;
    const connectedIntegrationId = `mixed-group-connected-${suffix}`;
    const oldGroup = `mixed-group-old-${suffix}`;
    const freshGroup = `mixed-group-fresh-${suffix}`;
    const publishedAt = new Date('2030-06-01T12:00:00.000Z');

    const makePost = (
      id: string,
      integrationId: string,
      parentPostId: string | null,
      content: string,
    ) => ({
      id,
      organizationId,
      integrationId,
      group: oldGroup,
      parentPostId,
      content,
      publishDate: publishedAt,
      state: State.QUEUE,
      settings: '{}',
      image: '[]',
    });

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Mixed group save test' },
      });
      await prisma.integration.createMany({
        data: [detachedIntegrationId, connectedIntegrationId].map((id) => ({
          id,
          internalId: id,
          organizationId,
          name: id,
          providerIdentifier: 'x',
          type: 'social',
          token: 'not-a-real-token',
        })),
      });
      await prisma.post.createMany({
        data: [
          makePost('detached-root', detachedIntegrationId, null, 'detached root'),
          makePost(
            'detached-child',
            detachedIntegrationId,
            'detached-root',
            'detached child'
          ),
          makePost(
            'connected-root',
            connectedIntegrationId,
            null,
            'connected root'
          ),
          makePost(
            'connected-child',
            connectedIntegrationId,
            'connected-root',
            'connected child'
          ),
        ],
      });

      await repository.createOrUpdatePost(
        'update',
        organizationId,
        publishedAt.toISOString(),
        {
          integration: { id: connectedIntegrationId },
          group: freshGroup,
          settings: { __type: 'x' },
          value: [
            { id: 'connected-root', content: 'edited root', delay: 0, image: [] },
            {
              id: 'connected-child',
              content: 'edited child',
              delay: 0,
              image: [],
            },
          ],
        } as any,
        [],
        CreationMethod.WEB
      );

      const saved = await prisma.post.findMany({
        where: { organizationId },
        orderBy: { id: 'asc' },
      });
      expect(saved).toHaveLength(4);
      expect(saved.every((post) => post.deletedAt === null)).toBe(true);
      expect(
        Object.fromEntries(
          saved.map((post) => [
            post.id,
            {
              group: post.group,
              content: post.content,
              parentPostId: post.parentPostId,
            },
          ])
        )
      ).toMatchObject({
        'detached-root': {
          group: oldGroup,
          content: 'detached root',
          parentPostId: null,
        },
        'detached-child': {
          group: oldGroup,
          content: 'detached child',
          parentPostId: 'detached-root',
        },
      });
      const connected = saved.filter((post) =>
        post.id.startsWith('connected-')
      );
      expect(connected.every((post) => post.group !== oldGroup)).toBe(true);
      expect(new Set(connected.map((post) => post.group)).size).toBe(1);
      expect(
        Object.fromEntries(connected.map((post) => [post.id, post.content]))
      ).toEqual({
        'connected-root': 'edited root',
        'connected-child': 'edited child',
      });
    } finally {
      await prisma.post.deleteMany({ where: { organizationId } });
      await prisma.integration.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });
});

type TestPrisma = ReturnType<typeof getTestPrisma>;

function makeRepository(prisma: TestPrisma) {
  const service = prisma as unknown as PrismaService;
  return new PostsRepository(
    new PrismaRepository<'post'>(service),
    {} as any,
    {} as any,
    new PrismaRepository<'tags'>(service),
    new PrismaRepository<'tagsPosts'>(service),
    {} as any,
    {} as any,
    {} as any,
    new PrismaTransaction(service)
  );
}

describe('PostsRepository.createOrUpdatePosts (integration)', () => {
  const orgId = 'posts-atomic-org';
  const integrationId = 'posts-atomic-integration';
  const future = '2030-01-01T10:00:00.000Z';

  async function cleanup(prisma: TestPrisma) {
    await prisma.tagsPosts.deleteMany({ where: { post: { organizationId: orgId } } });
    await prisma.post.deleteMany({ where: { organizationId: orgId } });
    await prisma.tags.deleteMany({ where: { orgId } });
    await prisma.integration.deleteMany({ where: { organizationId: orgId } });
    await prisma.organization.deleteMany({ where: { id: orgId } });
  }

  async function seedChannel(prisma: TestPrisma) {
    await prisma.organization.create({ data: { id: orgId, name: 'Atomic posts' } });
    await prisma.integration.create({
      data: {
        id: integrationId,
        internalId: integrationId,
        organizationId: orgId,
        name: 'Test channel',
        providerIdentifier: 'x',
        type: 'social',
        token: 'not-a-real-token',
      },
    });
  }

  it('rolls back earlier channel rows when a later channel fails', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);

    try {
      await cleanup(prisma);
      await seedChannel(prisma);
      await prisma.tags.create({
        data: { id: 'posts-atomic-tag', name: 'launch', color: '#fff', orgId },
      });

      await expect(
        repository.createOrUpdatePosts(
          'schedule',
          orgId,
          future,
          [
            {
              integration: { id: integrationId },
              settings: {},
              value: [{ id: '', content: 'channel A', delay: 0, image: [] }],
            } as any,
            {
              integration: { id: 'missing-integration' },
              settings: {},
              value: [{ id: '', content: 'channel B', delay: 0, image: [] }],
            } as any,
          ],
          [{ value: 'launch', label: 'launch' }],
          CreationMethod.WEB
        )
      ).rejects.toBeTruthy();

      expect(
        await prisma.post.count({ where: { organizationId: orgId } })
      ).toBe(0);
      expect(
        await prisma.tagsPosts.count({
          where: { post: { organizationId: orgId } },
        })
      ).toBe(0);
    } finally {
      await cleanup(prisma);
      await prisma.$disconnect();
    }
  });

  it('leaves the prior post, tags and old group intact when an update fails', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const originalDate = new Date('2030-02-01T09:00:00.000Z');

    try {
      await cleanup(prisma);
      await seedChannel(prisma);
      await prisma.tags.create({
        data: { id: 'posts-atomic-tag', name: 'launch', color: '#fff', orgId },
      });
      await prisma.post.create({
        data: {
          id: 'post-update',
          organizationId: orgId,
          integrationId,
          group: 'group-old',
          content: 'old content',
          publishDate: originalDate,
          state: 'QUEUE',
        },
      });
      await prisma.post.create({
        data: {
          id: 'post-sibling',
          organizationId: orgId,
          integrationId,
          group: 'group-old',
          content: 'sibling content',
          publishDate: originalDate,
          state: 'QUEUE',
        },
      });
      await prisma.tagsPosts.create({
        data: { postId: 'post-update', tagId: 'posts-atomic-tag' },
      });

      await expect(
        repository.createOrUpdatePosts(
          'update',
          orgId,
          future,
          [
            {
              integration: { id: integrationId },
              group: 'group-old',
              settings: {},
              value: [
                { id: 'post-update', content: 'new content', delay: 0, image: [] },
              ],
            } as any,
            {
              integration: { id: 'missing-integration' },
              settings: {},
              value: [{ id: '', content: 'channel B', delay: 0, image: [] }],
            } as any,
          ],
          [],
          CreationMethod.WEB
        )
      ).rejects.toBeTruthy();

      expect(
        await prisma.post.findUniqueOrThrow({ where: { id: 'post-update' } })
      ).toMatchObject({
        content: 'old content',
        group: 'group-old',
        publishDate: originalDate,
        state: 'QUEUE',
        deletedAt: null,
      });
      expect(
        await prisma.post.findUniqueOrThrow({ where: { id: 'post-sibling' } })
      ).toMatchObject({ deletedAt: null });
      expect(
        await prisma.tagsPosts.count({
          where: { post: { organizationId: orgId } },
        })
      ).toBe(1);
      expect(
        await prisma.post.count({
          where: { organizationId: orgId, content: 'channel B' },
        })
      ).toBe(0);
    } finally {
      await cleanup(prisma);
      await prisma.$disconnect();
    }
  });

  it('shares one fresh group across a multi-channel group edit', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const oldGroup = 'posts-atomic-old-group';

    try {
      await cleanup(prisma);
      await seedChannel(prisma);
      await prisma.post.createMany({
        data: [
          {
            id: 'post-group-a',
            organizationId: orgId,
            integrationId,
            group: oldGroup,
            content: 'old a',
            publishDate: new Date(future),
            state: 'QUEUE',
          },
          {
            id: 'post-group-b',
            organizationId: orgId,
            integrationId,
            group: oldGroup,
            content: 'old b',
            publishDate: new Date(future),
            state: 'QUEUE',
          },
        ],
      });

      const results = await repository.createOrUpdatePosts(
        'update',
        orgId,
        future,
        [
          {
            integration: { id: integrationId },
            group: oldGroup,
            settings: {},
            value: [{ id: 'post-group-a', content: 'new a', delay: 0, image: [] }],
          } as any,
          {
            integration: { id: integrationId },
            group: oldGroup,
            settings: {},
            value: [{ id: 'post-group-b', content: 'new b', delay: 0, image: [] }],
          } as any,
        ],
        [],
        CreationMethod.WEB
      );

      expect(results).toHaveLength(2);
      const saved = await prisma.post.findMany({
        where: { organizationId: orgId },
        orderBy: { id: 'asc' },
      });
      expect(saved).toHaveLength(2);
      expect(saved.every((post) => post.deletedAt === null)).toBe(true);
      expect(new Set(saved.map((post) => post.group)).size).toBe(1);
      expect(saved[0].group).not.toBe(oldGroup);
      expect(Object.fromEntries(saved.map((post) => [post.id, post.content]))).toEqual({
        'post-group-a': 'new a',
        'post-group-b': 'new b',
      });
    } finally {
      await cleanup(prisma);
      await prisma.$disconnect();
    }
  });
});

describe('PostsRepository.deleteImportedPostsByGroup (integration)', () => {
  it('leaves no imported post or non-cascading dependent rows behind', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'popularPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'comments'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'errors'>(prisma as unknown as PrismaService),
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `delete-imported-org-${suffix}`;
    const integrationId = `delete-imported-integration-${suffix}`;
    const group = `delete-imported-group-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Delete imported test org' },
      });
      await prisma.integration.create({
        data: {
          id: integrationId,
          internalId: `delete-imported-account-${suffix}`,
          organizationId,
          name: 'Delete imported test channel',
          providerIdentifier: 'threads',
          type: 'social',
          token: 'not-used-by-this-repository-test',
        },
      });
      const imported = await prisma.post.create({
        data: {
          organizationId,
          integrationId,
          content: 'imported snapshot content',
          publishDate: new Date(),
          group,
          state: State.PUBLISHED,
          creationMethod: CreationMethod.IMPORT,
          releaseId: `threads-release-${suffix}`,
          releaseURL: 'https://threads.example/post/1',
          image: JSON.stringify([{ path: 'https://cdn.example/imported.jpg' }]),
        },
      });
      // Errors has no onDelete cascade; the delete would fail with an FK
      // violation unless the repository clears it first.
      await prisma.errors.create({
        data: {
          message: 'imported post error',
          platform: 'threads',
          organizationId,
          postId: imported.id,
        },
      });

      await expect(
        repository.deleteImportedPostsByGroup(organizationId, group),
      ).resolves.toEqual({ count: 1, ids: [imported.id] });

      expect(await prisma.post.findUnique({ where: { id: imported.id } })).toBeNull();
      expect(await prisma.errors.count({ where: { postId: imported.id } })).toBe(0);
    } finally {
      await prisma.errors.deleteMany({ where: { organizationId } });
      await prisma.post.deleteMany({ where: { organizationId } });
      await prisma.integration.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });
});
