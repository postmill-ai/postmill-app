import { inject, vi } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PostsRepository } from './posts.repository';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { PostsService } from './posts.service';
import { PostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    createFunction: vi.fn((opts: any, handler: any) => ({
      opts,
      handler,
    })),
    send: vi.fn(async () => undefined),
  },
  isInngestEnabled: vi.fn(() => false),
}));

vi.mock('@postmill-ai/backend/providers.generated', () => ({
  providerModules: [
    {
      manifest: { domain: 'social', providerId: 'x', version: 'v1' },
      create: () => ({ identifier: 'x', maxConcurrentJob: 1 }),
    },
  ],
}));

import { createPostPublishFunctions } from '@postmill-ai/backend/inngest/functions/post-publish';
import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';

describe('thread publishing after status changes and retries (integration)', () => {
  const makeRepository = (prisma: ReturnType<typeof getTestPrisma>) =>
    new PostsRepository(
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'popularPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'comments'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tags'>(prisma as unknown as PrismaService),
      new PrismaRepository<'tagsPosts'>(prisma as unknown as PrismaService),
      new PrismaRepository<'errors'>(prisma as unknown as PrismaService),
      new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
      new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );

  const makeService = (repository: PostsRepository) =>
    new PostsService(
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
      {} as any,
      {} as any
    );

  const makeClient = (prisma: ReturnType<typeof getTestPrisma>) => {
    const repository = makeRepository(prisma);
    const service = makeService(repository);
    const activity = new PostActivity(
      service,
      { getPauseState: vi.fn(async () => ({ pausedAt: null })) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { dispatchEvent: vi.fn(async () => undefined) } as any,
      {} as any,
      { run: vi.fn(async (_integration: any, fn: () => any) => fn()) } as any,
      {} as any,
      repository
    );

    const postSocial = vi.fn(async (_integration: any, [post]: any[]) => [
      {
        id: post.id,
        postId: `root-${post.id}`,
        releaseURL: `http://x/root/${post.id}`,
      },
    ]);
    const postComment = vi.fn(
      async (_rootId: any, _lastId: any, _integration: any, [post]: any[]) => [
        {
          id: post.id,
          postId: `comment-${post.id}`,
          releaseURL: `http://x/comment/${post.id}`,
        },
      ]
    );
    activity.hasActivePublishingPlan = vi.fn(async () => true);
    activity.isCommentable = vi.fn(async () => true);
    activity.postSocial = postSocial;
    activity.postComment = postComment;
    activity.notifyPostPublished = vi.fn(async () => undefined);
    activity.notifyPostFailed = vi.fn(async () => undefined);
    activity.sendWebhooks = vi.fn(async () => undefined);
    activity.internalPlugs = vi.fn(async () => []);
    activity.globalPlugs = vi.fn(async () => []);
    activity.supportsFirstComment = vi.fn(async () => false);
    const postThreadFinisher = vi.spyOn(activity, 'postThreadFinisher');
    const changeState = vi.spyOn(activity, 'changeState');

    const handler = () => {
      vi.mocked(inngest.createFunction).mockClear();
      createPostPublishFunctions(activity);
      const call = vi
        .mocked(inngest.createFunction)
        .mock.calls.find(([opts]: any[]) => opts.id === 'post-publish-x');
      expect(call).toBeDefined();
      return call![1] as (args: any) => Promise<any>;
    };

    return {
      repository,
      service,
      activity,
      postSocial,
      postComment,
      postThreadFinisher,
      changeState,
      handler,
    };
  };

  const makeStep = () => ({
    run: vi.fn(async (_id: string, fn: () => any) => fn()),
    sleep: vi.fn(async () => undefined),
    sendEvent: vi.fn(async () => undefined),
    waitForEvent: vi.fn(async () => undefined),
  });

  const runEvent = (postId: string, organizationId: string) => ({
    data: {
      postId,
      organizationId,
      taskQueue: 'x',
      maxConcurrentJob: 1,
    },
  });

  async function seedThread(
    prisma: ReturnType<typeof getTestPrisma>,
    suffix: string,
    states: { root: any; children: any[] }
  ) {
    const organizationId = `thread-publish-org-${suffix}`;
    const integrationId = `thread-publish-int-${suffix}`;
    const rootId = `thread-publish-root-${suffix}`;
    const child2Id = `thread-publish-child2-${suffix}`;
    const child3Id = `thread-publish-child3-${suffix}`;
    const publishDate = new Date(Date.now() + 60 * 60 * 1000);

    await prisma.organization.create({
      data: { id: organizationId, name: 'Thread publish test' },
    });
    await prisma.integration.create({
      data: {
        id: integrationId,
        internalId: integrationId,
        organizationId,
        name: 'X channel',
        providerIdentifier: 'x',
        type: 'social',
        token: new EncryptionService().encrypt('not-a-real-token'),
      },
    });
    await prisma.post.createMany({
      data: [
        {
          id: rootId,
          organizationId,
          integrationId,
          group: `thread-publish-group-${suffix}`,
          content: 'Root',
          publishDate,
          state: states.root,
          settings: JSON.stringify({}),
        },
        {
          id: child2Id,
          organizationId,
          integrationId,
          group: `thread-publish-group-${suffix}`,
          parentPostId: rootId,
          content: 'Child 2',
          publishDate,
          delay: 0,
          state: states.children[0],
          settings: JSON.stringify({}),
        },
        {
          id: child3Id,
          organizationId,
          integrationId,
          group: `thread-publish-group-${suffix}`,
          parentPostId: child2Id,
          content: 'Child 3',
          publishDate,
          delay: 0,
          state: states.children[1],
          settings: JSON.stringify({}),
        },
      ],
    });

    return {
      organizationId,
      integrationId,
      rootId,
      child2Id,
      child3Id,
    };
  }

  async function cleanup(
    prisma: ReturnType<typeof getTestPrisma>,
    organizationId: string
  ) {
    await prisma.post.deleteMany({ where: { organizationId } });
    await prisma.integration.deleteMany({ where: { organizationId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
  }

  it('publishes every follow-up of a DRAFT thread scheduled through changePostStatus', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { service, activity, postComment, handler } = makeClient(prisma);
    const ids = await seedThread(prisma, 'draft', {
      root: 'DRAFT',
      children: ['DRAFT', 'DRAFT'],
    });

    try {
      vi.spyOn(service, 'validatePosts').mockResolvedValue([]);
      const startWorkflow = vi
        .spyOn(service, 'startWorkflow')
        .mockResolvedValue(undefined as any);

      await expect(
        service.changePostStatus(ids.organizationId, ids.rootId, 'schedule')
      ).resolves.toEqual({ id: ids.rootId, state: 'QUEUE' });

      expect(startWorkflow).toHaveBeenCalledWith(
        'x',
        ids.rootId,
        ids.organizationId,
        'QUEUE',
        'v1'
      );
      const afterSchedule = await prisma.post.findMany({
        where: { organizationId: ids.organizationId },
        orderBy: { createdAt: 'asc' },
      });
      expect(
        Object.fromEntries(afterSchedule.map((post) => [post.id, post.state]))
      ).toMatchObject({
        [ids.rootId]: 'QUEUE',
        [ids.child2Id]: 'DRAFT',
        [ids.child3Id]: 'DRAFT',
      });

      await handler()({
        step: makeStep(),
        event: runEvent(ids.rootId, ids.organizationId),
      });

      const posts = await prisma.post.findMany({
        where: { organizationId: ids.organizationId },
      });
      expect(
        Object.fromEntries(posts.map((post) => [post.id, post.state]))
      ).toEqual({
        [ids.rootId]: 'PUBLISHED',
        [ids.child2Id]: 'PUBLISHED',
        [ids.child3Id]: 'PUBLISHED',
      });
      expect(activity.postSocial).toHaveBeenCalledTimes(1);
      expect(
        postComment.mock.calls.map((call: any[]) => call[3][0].id)
      ).toEqual([ids.child2Id, ids.child3Id]);
    } finally {
      await cleanup(prisma, ids.organizationId);
      await prisma.$disconnect();
    }
  });

  it('publishes every ERROR follow-up after retrying the failed root', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { service, activity, postComment, handler } = makeClient(prisma);
    const ids = await seedThread(prisma, 'retry', {
      root: 'ERROR',
      children: ['ERROR', 'ERROR'],
    });

    try {
      await prisma.post.updateMany({
        where: { organizationId: ids.organizationId },
        data: {
          error:
            'This post missed its scheduled time by more than 2 days and was not published automatically. Verify the channel, then retry this post.',
        },
      });
      const startWorkflow = vi
        .spyOn(service, 'startWorkflow')
        .mockResolvedValue(undefined as any);

      await expect(
        service.retryPost(ids.organizationId, ids.rootId)
      ).resolves.toEqual({ success: true });
      expect(startWorkflow).toHaveBeenCalledWith(
        'x',
        ids.rootId,
        ids.organizationId,
        'QUEUE',
        'v1'
      );
      const afterRetry = await prisma.post.findMany({
        where: { organizationId: ids.organizationId },
      });
      expect(
        Object.fromEntries(afterRetry.map((post) => [post.id, post.state]))
      ).toEqual({
        [ids.rootId]: 'QUEUE',
        [ids.child2Id]: 'ERROR',
        [ids.child3Id]: 'ERROR',
      });

      await handler()({
        step: makeStep(),
        event: runEvent(ids.rootId, ids.organizationId),
      });

      const posts = await prisma.post.findMany({
        where: { organizationId: ids.organizationId },
      });
      expect(
        Object.fromEntries(posts.map((post) => [post.id, post.state]))
      ).toEqual({
        [ids.rootId]: 'PUBLISHED',
        [ids.child2Id]: 'PUBLISHED',
        [ids.child3Id]: 'PUBLISHED',
      });
      expect(activity.postSocial).toHaveBeenCalledTimes(1);
      expect(
        postComment.mock.calls.map((call: any[]) => call[3][0].id)
      ).toEqual([ids.child2Id, ids.child3Id]);
    } finally {
      await cleanup(prisma, ids.organizationId);
      await prisma.$disconnect();
    }
  });

  it('does not double-post a child already PUBLISHING under another run', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const {
      activity,
      postComment,
      postThreadFinisher,
      changeState,
      handler,
    } = makeClient(prisma);
    const ids = await seedThread(prisma, 'publishing', {
      root: 'QUEUE',
      children: ['PUBLISHING', 'QUEUE'],
    });

    try {
      const claimedAt = new Date();
      await prisma.post.update({
        where: { id: ids.child2Id },
        data: {
          publishClaimedAt: claimedAt,
          publishRunId: 'another-run',
        },
      });

      await handler()({
        step: makeStep(),
        event: runEvent(ids.rootId, ids.organizationId),
      });

      const root = await prisma.post.findUniqueOrThrow({
        where: { id: ids.rootId },
      });
      const child2 = await prisma.post.findUniqueOrThrow({
        where: { id: ids.child2Id },
      });
      const child3 = await prisma.post.findUniqueOrThrow({
        where: { id: ids.child3Id },
      });

      expect(root.state).toBe('PUBLISHED');
      expect(root.releaseId).toBe(`root-${ids.rootId}`);
      expect(child2.state).toBe('PUBLISHING');
      expect(child2.publishRunId).toBe('another-run');
      expect(child2.publishClaimedAt).toEqual(claimedAt);
      expect(child2.releaseId).toBeNull();
      expect(child3.state).toBe('QUEUE');
      expect(activity.postSocial).toHaveBeenCalledTimes(1);
      expect(postComment).not.toHaveBeenCalled();
      expect(postThreadFinisher).not.toHaveBeenCalled();
      expect(changeState).not.toHaveBeenCalled();
    } finally {
      await cleanup(prisma, ids.organizationId);
      await prisma.$disconnect();
    }
  });
});
