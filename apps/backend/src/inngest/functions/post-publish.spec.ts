import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    // Inngest v4: createFunction(options, handler) — triggers live in options.
    createFunction: vi.fn((opts: any, handler: any) => ({
      opts,
      handler,
    })),
  },
}));

// post-publish derives its per-provider task queues at import time from the
// generated provider modules (the kernel's single source of truth). Mock a
// small social subset (plus one non-social module that must be ignored).
vi.mock('@postmill-ai/backend/providers.generated', () => ({
  providerModules: [
    { manifest: { domain: 'social', providerId: 'x', version: 'v1' }, create: () => ({ identifier: 'x', maxConcurrentJob: 1 }) },
    { manifest: { domain: 'social', providerId: 'instagram', version: 'v1' }, create: () => ({ identifier: 'instagram', maxConcurrentJob: 400 }) },
    { manifest: { domain: 'social', providerId: 'instagram-standalone', version: 'v1' }, create: () => ({ identifier: 'instagram-standalone', maxConcurrentJob: 200 }) },
    { manifest: { domain: 'social', providerId: 'mastodon', version: 'v1' }, create: () => ({ identifier: 'mastodon', maxConcurrentJob: 5 }) },
    { manifest: { domain: 'ai', providerId: 'openai', version: 'v1' } },
  ],
}));

import { createPostPublishFunctions } from './post-publish';
import {
  PostActivity,
  NO_ACTIVE_PLAN_MESSAGE,
} from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';
import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { postPublishEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { providerModules } from '@postmill-ai/backend/providers.generated';
import { SocialPostPartialError } from '@postmill-ai/provider-kernel';
import { PostsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.repository';

describe('createPostPublishFunctions', () => {
  const postActivity = {} as any;

  beforeEach(() => {
    vi.mocked(inngest.createFunction).mockClear();
  });

  it('generates one function per unique task queue', () => {
    createPostPublishFunctions(postActivity);

    const expectedQueues = new Set(
      providerModules
        .filter((m: any) => m.manifest.domain === 'social' && m.create)
        .map((m: any) => m.create().identifier.split('-')[0].toLowerCase())
    );

    expect(inngest.createFunction).toHaveBeenCalledTimes(expectedQueues.size);
  });

  it('names each function post-publish-{taskQueue} and sets the provider concurrency limit', () => {
    createPostPublishFunctions(postActivity);

    const xCall = vi.mocked(inngest.createFunction).mock.calls.find(
      (call) => call[0].id === 'post-publish-x'
    );

    expect(xCall).toBeDefined();
    // 2.6 — concurrency is keyed per tenant so one org can't starve the rest.
    expect(xCall![0].concurrency).toEqual({
      limit: 1,
      key: 'event.data.organizationId',
    });
  });

  it('uses the most conservative limit when provider variants share a task queue', () => {
    createPostPublishFunctions(postActivity);

    const instagramCall = vi.mocked(inngest.createFunction).mock.calls.find(
      (call) => call[0].id === 'post-publish-instagram'
    );

    // instagram = 400, instagram-standalone = 200 → queue limit is 200
    expect(instagramCall).toBeDefined();
    expect(instagramCall![0].concurrency).toEqual({
      limit: 200,
      key: 'event.data.organizationId',
    });
  });

  it('routes each function by event.data.taskQueue', () => {
    createPostPublishFunctions(postActivity);

    const mastodonCall = vi.mocked(inngest.createFunction).mock.calls.find(
      (call) => call[0].id === 'post-publish-mastodon'
    );

    expect(mastodonCall![0].triggers).toEqual([
      {
        event: postPublishEvent,
        if: 'event.data.taskQueue == "mastodon"',
      },
    ]);
  });

  it('declares cancelOn keyed by postId on every generated function', () => {
    createPostPublishFunctions(postActivity);

    const anyCall = vi.mocked(inngest.createFunction).mock.calls[0];

    expect(anyCall[0].cancelOn).toEqual([
      {
        event: 'post/cancel',
        if: 'async.data.postId == event.data.postId',
      },
    ]);
  });
});

// --- Handler behaviour (runPostPublish) ---------------------------------------

const makeStep = () => ({
  run: vi.fn(async (_id: string, fn: () => any) => fn()),
  sleep: vi.fn(async () => {}),
  sendEvent: vi.fn(async () => {}),
  waitForEvent: vi.fn(async () => {}),
});

// Mirrors Inngest's step state boundary: step outputs are JSON-serialized and
// errors lose custom fields unless they are returned as normal step data.
const makeSerializingStep = () => ({
  ...makeStep(),
  run: vi.fn(async (_id: string, fn: () => any) => {
    const value = await fn();
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }),
});

const rootPost = (over: any = {}) => ({
  id: 'post-1',
  organizationId: 'org-1',
  state: 'QUEUE',
  integrationId: 'int-1',
  publishDate: new Date(Date.now() - 1000).toISOString(),
  createdAt: new Date('2026-07-01T00:00:00.000Z'),
  settings: JSON.stringify({}),
  intervalInDays: null,
  repeatGeneration: 0,
  integration: {
    id: 'int-1',
    organizationId: 'org-1',
    providerIdentifier: 'x',
    name: 'X',
    token: 't',
  },
  ...over,
});

const makeActivity = (over: any = {}) => {
  const post = rootPost();
  return {
    getPost: vi.fn(async () => post),
    getPostsList: vi.fn(async () => [post]),
    hasActivePublishingPlan: vi.fn(async () => true),
    isCommentable: vi.fn(async () => false),
    claimForPublish: vi.fn(async () => 1),
    claimChildForPublish: vi.fn(async () => 1),
    claimForRepeat: vi.fn(async () => 1),
    markPublishAttempt: vi.fn(async () => 1),
    isOrganizationPaused: vi.fn(async () => false),
    postSocial: vi.fn(async () => [
      { postId: 'PLATFORM123', releaseURL: 'http://x/1' },
    ]),
    postComment: vi.fn(async () => [
      { postId: 'PLATFORMC', releaseURL: 'http://x/c' },
    ]),
    postThreadFinisher: vi.fn(async () => []),
    updatePost: vi.fn(async () => {}),
    savePartialPost: vi.fn(async () => {}),
    notifyPostPublished: vi.fn(async () => {}),
    notifyPostFailed: vi.fn(async () => {}),
    notifyPostPublishOutcomeUnknown: vi.fn(async () => {}),
    notifyChannelError: vi.fn(async () => {}),
    changeState: vi.fn(async () => {}),
    refreshTokenWithCause: vi.fn(async () => ({ accessToken: 'new' })),
    supportsFirstComment: vi.fn(async () => true),
    postFirstComment: vi.fn(async () => [
      { postId: 'FC', releaseURL: 'http://x/fc' },
    ]),
    notifyFirstCommentUnsupported: vi.fn(async () => {}),
    notifyFirstCommentFailed: vi.fn(async () => {}),
    updatePostSettings: vi.fn(async () => {}),
    sendWebhooks: vi.fn(async () => {}),
    internalPlugs: vi.fn(async () => []),
    globalPlugs: vi.fn(async () => []),
    ...over,
  } as any;
};

const getHandler = (postActivity: any) => {
  vi.mocked(inngest.createFunction).mockClear();
  createPostPublishFunctions(postActivity);
  // v4 — createFunction(opts, handler): index 1 is the handler.
  return vi.mocked(inngest.createFunction).mock.calls[0][1] as (a: any) => any;
};

const runEvent = (over: any = {}) => ({
  data: {
    postId: 'post-1',
    organizationId: 'org-1',
    taskQueue: 'x',
    maxConcurrentJob: 1,
    postNow: false,
    ...over,
  },
});

describe('runPostPublish handler', () => {
  it('does not claim or publish an undated channel-less row', async () => {
    const activity = makeActivity({
      getPost: vi.fn(async () =>
        rootPost({ publishDate: null, integrationId: null, integration: null })
      ),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.claimForPublish).not.toHaveBeenCalled();
    expect(activity.postSocial).not.toHaveBeenCalled();
    expect(activity.changeState).not.toHaveBeenCalled();
  });

  it('KAN-2707 — marks the post ERROR with the no-active-plan message when the workspace has no live plan', async () => {
    const activity = makeActivity({
      hasActivePublishingPlan: vi.fn(async () => false),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.hasActivePublishingPlan).toHaveBeenCalledWith('org-1');
    expect(activity.changeState).toHaveBeenCalledWith(
      'post-1',
      'ERROR',
      'org-1',
      NO_ACTIVE_PLAN_MESSAGE
    );
    expect(NO_ACTIVE_PLAN_MESSAGE).toMatch(/no active plan/i);
    expect(activity.claimForPublish).not.toHaveBeenCalled();
    expect(activity.postSocial).not.toHaveBeenCalled();
  });

  it('KAN-2707 — a stale event for an already-published post does not check the plan or flip it to ERROR', async () => {
    const activity = makeActivity({
      getPost: vi.fn(async () => rootPost({ state: 'PUBLISHED' })),
      hasActivePublishingPlan: vi.fn(async () => false),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.hasActivePublishingPlan).not.toHaveBeenCalled();
    expect(activity.changeState).not.toHaveBeenCalled();
  });

  it('KAN-2707 — a missing post still records the original No Post error', async () => {
    const activity = makeActivity({
      getPost: vi.fn(async () => false),
      hasActivePublishingPlan: vi.fn(async () => false),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.hasActivePublishingPlan).not.toHaveBeenCalled();
    expect(activity.changeState).toHaveBeenCalledWith(
      'post-1',
      'ERROR',
      'org-1',
      'No Post'
    );
  });

  it('0.7 — aborts without posting when claimForPublish loses the race (0)', async () => {
    const activity = makeActivity({ claimForPublish: vi.fn(async () => 0) });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.claimForPublish).toHaveBeenCalledTimes(1);
    expect(activity.postSocial).not.toHaveBeenCalled();
  });

  it('0.7 — proceeds to post when claimForPublish wins the race (1)', async () => {
    const activity = makeActivity({ claimForPublish: vi.fn(async () => 1) });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
  });

  it('KAN-948 — stamps the publish attempt inside post-social before the provider call', async () => {
    const order: string[] = [];
    const activity = makeActivity({
      markPublishAttempt: vi.fn(async () => {
        order.push('attempt');
        return 1;
      }),
      postSocial: vi.fn(async () => {
        order.push('post');
        return [{ postId: 'PLATFORM123', releaseURL: 'http://x/1' }];
      }),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(step.run).toHaveBeenCalledWith('post-social', expect.any(Function));
    expect(activity.markPublishAttempt).toHaveBeenCalledWith(
      'post-1',
      'org-1'
    );
    expect(order).toEqual(['attempt', 'post']);
  });

  it('KAN-2774 — skips postSocial when the attempt stamp loses the claimed row', async () => {
    const activity = makeActivity({
      markPublishAttempt: vi.fn(async () => 0),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.markPublishAttempt).toHaveBeenCalledWith(
      'post-1',
      'org-1'
    );
    expect(activity.postSocial).not.toHaveBeenCalled();
    expect(activity.updatePost).not.toHaveBeenCalled();
    expect(activity.changeState).not.toHaveBeenCalled();
  });

  it('KAN-2774 — a repeat occurrence still publishes when the attempt stamp matches the PUBLISHED row', async () => {
    const post = rootPost({
      state: 'PUBLISHED',
      intervalInDays: 1,
      repeatGeneration: 4,
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
      markPublishAttempt: vi.fn(async () => 0),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({
      step,
      event: runEvent({
        postNow: true,
        repeat: true,
        repeatGeneration: 4,
        occurrenceDate: '2026-07-08T00:00:00.000Z',
      }),
    });

    expect(activity.claimForRepeat).toHaveBeenCalledTimes(1);
    expect(activity.markPublishAttempt).toHaveBeenCalledWith('post-1', 'org-1');
    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.updatePost).toHaveBeenCalledWith(
      'post-1',
      'PLATFORM123',
      'http://x/1',
      'org-1',
      undefined,
      undefined
    );
    const repeatSends = step.sendEvent.mock.calls.filter(([id]: [string]) =>
      id.startsWith('repeat-post-')
    );
    expect(repeatSends).toHaveLength(1);
    expect(activity.changeState).not.toHaveBeenCalled();
  });

  it('KAN-2774 — waits for a retried child comment delay before claiming it', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'root-release',
      releaseURL: 'http://x/root',
      parentPostId: null,
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      parentPostId: root.id,
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 240,
      settings: JSON.stringify({}),
      integration: root.integration,
    };
    const order: string[] = [];
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async () => {
        order.push('claim');
        return 1;
      }),
      markPublishAttempt: vi.fn(async () => {
        order.push('attempt');
        return 1;
      }),
      postComment: vi.fn(async () => {
        order.push('comment');
        return [{ id: child.id, postId: 'child-release', releaseURL: 'http://x/c' }];
      }),
    });
    const handler = getHandler(activity);
    const baseStep = makeStep();
    const step = {
      ...baseStep,
      sleep: vi.fn(async (id: string) => {
        if (id === 'wait-comment-delay') {
          order.push('delay');
        }
      }),
    };

    await handler({ step, event: runEvent({ postId: child.id }) });

    expect(order).toEqual(['delay', 'claim', 'attempt', 'comment']);
    expect(step.sleep).toHaveBeenCalledWith('wait-comment-delay', 240 * 60000);
    expect(activity.claimForPublish).toHaveBeenCalledWith(
      child.id,
      'org-1',
      undefined
    );
  });

  it('KAN-2774 — waits for resume before claiming a retried thread child', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'root-release',
      releaseURL: 'http://x/root',
      parentPostId: null,
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      parentPostId: root.id,
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 0,
      settings: JSON.stringify({}),
      integration: root.integration,
    };
    const order: string[] = [];
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      isOrganizationPaused: vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false),
      claimForPublish: vi.fn(async () => {
        order.push('claim');
        return 1;
      }),
      markPublishAttempt: vi.fn(async () => {
        order.push('attempt');
        return 1;
      }),
      postComment: vi.fn(async () => {
        order.push('comment');
        return [{ id: child.id, postId: 'child-release', releaseURL: 'http://x/c' }];
      }),
    });
    const handler = getHandler(activity);
    const baseStep = makeStep();
    const step = {
      ...baseStep,
      waitForEvent: vi.fn(async (id: string) => {
        if (id === 'wait-for-resume-comment-1') {
          order.push('resume');
        }
      }),
    };

    await handler({ step, event: runEvent({ postId: child.id }) });

    expect(order).toEqual(['resume', 'claim', 'attempt', 'comment']);
    expect(step.waitForEvent).toHaveBeenCalledWith(
      'wait-for-resume-comment-1',
      expect.objectContaining({ event: 'post/resume' })
    );
  });

  it('KAN-2774 — skips postComment when the retried child attempt stamp loses the claim', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'root-release',
      releaseURL: 'http://x/root',
      parentPostId: null,
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      parentPostId: root.id,
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 0,
      settings: JSON.stringify({}),
      integration: root.integration,
    };
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      markPublishAttempt: vi.fn(async () => 0),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({ postId: child.id }),
    });

    expect(activity.claimForPublish).toHaveBeenCalledTimes(1);
    expect(activity.markPublishAttempt).toHaveBeenCalledWith(
      child.id,
      'org-1'
    );
    expect(activity.postComment).not.toHaveBeenCalled();
    expect(activity.updatePost).not.toHaveBeenCalled();
    expect(activity.changeState).not.toHaveBeenCalled();
  });

  it('KAN-2774 — a retried recurring occurrence reposts already-PUBLISHED thread children after a zero-row claim and stamp', async () => {
    const root: any = rootPost({
      state: 'QUEUE',
      intervalInDays: 1,
      releaseId: 'OLDROOT',
      releaseURL: 'http://x/old-root',
    });
    const child: any = {
      id: 'post-2',
      organizationId: 'org-1',
      parentPostId: root.id,
      state: 'PUBLISHED',
      integrationId: 'int-1',
      publishDate: root.publishDate,
      releaseId: 'OLDCHILD',
      releaseURL: 'http://x/old-child',
      delay: 0,
      settings: JSON.stringify({}),
      integration: root.integration,
    };
    const order: string[] = [];
    const activity = makeActivity({
      getPost: vi.fn(async () => root),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async (id: string) => {
        order.push(`claim:${id}`);
        if (id === root.id && root.state === 'QUEUE') {
          root.state = 'PUBLISHING';
          return 1;
        }
        return 0;
      }),
      claimChildForPublish: vi.fn(async (id: string) => {
        order.push(`claim:${id}`);
        // The thread child is already PUBLISHED from the earlier occurrence,
        // so the child claim updates zero rows.
        return 0;
      }),
      markPublishAttempt: vi.fn(async (id: string) => {
        order.push(`attempt:${id}`);
        // markPublishAttempt only matches PUBLISHING rows; the already-
        // PUBLISHED child therefore stamps zero rows.
        return id === root.id ? 1 : 0;
      }),
      postSocial: vi.fn(async () => {
        order.push('post:post-1');
        return [{ postId: 'NEWROOT', releaseURL: 'http://x/new-root' }];
      }),
      postComment: vi.fn(async (_rootId: any, _lastId: any, _i: any, [post]: any) => {
        order.push(`comment:${post.id}`);
        return [
          {
            id: post.id,
            postId: 'NEWCHILD',
            releaseURL: 'http://x/new-child',
          },
        ];
      }),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(order).toEqual([
      'claim:post-1',
      'attempt:post-1',
      'post:post-1',
      'claim:post-2',
      'attempt:post-2',
      'comment:post-2',
    ]);
    expect(activity.postComment).toHaveBeenCalledTimes(1);
    expect(activity.updatePost).toHaveBeenCalledWith(
      'post-1',
      'NEWROOT',
      'http://x/new-root',
      'org-1',
      undefined,
      undefined
    );
    expect(activity.updatePost).toHaveBeenCalledWith(
      'post-2',
      'NEWCHILD',
      'http://x/new-child',
      'org-1',
      undefined,
      undefined
    );
    expect(activity.postThreadFinisher).toHaveBeenCalledTimes(1);
    const repeatSends = step.sendEvent.mock.calls.filter(([id]: [string]) =>
      id.startsWith('repeat-post-')
    );
    expect(repeatSends).toHaveLength(1);
    expect(activity.changeState).not.toHaveBeenCalled();
  });

  it('KAN-2756 — stamps the publish attempt for a retried child inside post-comment before the provider call', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'PLATFORMROOT',
      releaseURL: 'http://x/root',
    });
    const child: any = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 0,
      integration: root.integration,
    };
    const order: string[] = [];
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async () => {
        child.state = 'PUBLISHING';
        return 1;
      }),
      markPublishAttempt: vi.fn(async () => {
        order.push('attempt');
        return 1;
      }),
      postComment: vi.fn(async () => {
        order.push('comment');
        return [{ id: child.id, postId: 'c1', releaseURL: 'http://x/c1' }];
      }),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({
      step,
      event: runEvent({ postId: child.id }),
    });

    expect(step.run).toHaveBeenCalledWith('post-comment', expect.any(Function));
    expect(activity.markPublishAttempt).toHaveBeenCalledWith(
      child.id,
      'org-1'
    );
    expect(order).toEqual(['attempt', 'comment']);
  });

  it('KAN-2756 — a retried child that dies after the comment step is flagged ERROR by stale recovery, not reset to QUEUE', async () => {
    const claimedAt = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'PLATFORMROOT',
      releaseURL: 'http://x/root',
    });
    const child: any = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: claimedAt,
      publishClaimedAt: null,
      publishAttemptedAt: null,
      delay: 0,
      integration: root.integration,
    };

    // In-memory post model implementing only the writes used by
    // markPublishAttempt and recoverStalePublishing.
    const updateMany = vi.fn(async (args: any) => {
      if (args.where.id === child.id && args.where.state === 'PUBLISHING') {
        if (child.state !== 'PUBLISHING') return { count: 0 };
        child.publishAttemptedAt = args.data.publishAttemptedAt;
        return { count: 1 };
      }
      if (args.where.id?.in?.includes(child.id)) {
        if (child.state !== args.where.state) return { count: 0 };
        Object.assign(child, args.data);
        return { count: 1 };
      }
      return { count: 0 };
    });
    const findMany = vi.fn(async () => {
      if (child.state !== 'PUBLISHING') return [];
      return [
        {
          id: child.id,
          organizationId: child.organizationId,
          publishClaimedAt: child.publishClaimedAt,
          publishAttemptedAt: child.publishAttemptedAt,
          integration: { name: 'X' },
        },
      ];
    });
    const updateManyAndReturn = vi.fn(async (args: any) => {
      if (
        child.state !== 'PUBLISHING' ||
        !args.where.id.in.includes(child.id)
      ) {
        return [];
      }
      Object.assign(child, args.data);
      return [{ id: child.id }];
    });
    const repository = Object.create(
      PostsRepository.prototype
    ) as PostsRepository;
    (repository as any)._post = {
      model: { post: { findMany, updateMany, updateManyAndReturn } },
    };

    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async () => {
        child.state = 'PUBLISHING';
        child.publishClaimedAt = claimedAt;
        child.publishAttemptedAt = null;
        return 1;
      }),
      markPublishAttempt: vi.fn((id: string, orgId: string) =>
        repository.markPublishAttempt(id, orgId)
      ),
      postComment: vi.fn(async () => [
        { id: child.id, postId: 'c1', releaseURL: 'http://x/c1' },
      ]),
    });
    const handler = getHandler(activity);
    const baseStep = makeStep();
    const dyingStep = {
      ...baseStep,
      run: vi.fn(async (id: string, fn: () => any) => {
        // The run dies after post-comment, before update-post can persist
        // PUBLISHED for the child.
        if (id === 'update-post' || id === 'record-published') {
          throw new Error('run terminated');
        }
        return fn();
      }),
    };

    await expect(
      handler({
        step: dyingStep,
        event: runEvent({ postId: child.id }),
      })
    ).rejects.toThrow('run terminated');

    expect(activity.postComment).toHaveBeenCalledTimes(1);
    expect(child.publishAttemptedAt).toEqual(expect.any(Date));
    expect(child.state).toBe('PUBLISHING');

    const recovery = await repository.recoverStalePublishing();

    expect(recovery.reset).toBe(0);
    expect(recovery.flagged).toEqual([
      { id: child.id, organizationId: 'org-1', integrationName: 'X' },
    ]);
    expect(child.state).toBe('ERROR');
    expect(child.error).toContain('Publish outcome unknown');
    expect(
      updateMany.mock.calls.some(([args]: any[]) => args.data?.state === 'QUEUE')
    ).toBe(false);
  });

  it('KAN-2776 — a live retried child waits its comment delay before claiming, so stale recovery does not flag it mid-delay', async () => {
    const claimedAt = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'PLATFORMROOT',
      releaseURL: 'http://x/root',
    });
    const child: any = {
      id: 'post-2',
      organizationId: 'org-1',
      parentPostId: root.id,
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() + 60 * 1000).toISOString(),
      publishClaimedAt: null,
      publishAttemptedAt: null,
      delay: 240,
      integration: root.integration,
    };

    const updateMany = vi.fn(async (args: any) => {
      const where = args.where || {};
      if (where.state === 'QUEUE' && where.id === child.id) {
        if (child.state !== 'QUEUE') return { count: 0 };
        Object.assign(child, args.data);
        // Simulate a claim that has already crossed the 3-hour stale grace,
        // as the hourly sweep observes it during the delayed run.
        if (args.data.state === 'PUBLISHING') {
          child.publishClaimedAt = claimedAt;
        }
        return { count: 1 };
      }
      if (
        where.state === 'PUBLISHING' &&
        where.id === child.id &&
        args.data.publishAttemptedAt
      ) {
        if (child.state !== 'PUBLISHING') return { count: 0 };
        child.publishAttemptedAt = args.data.publishAttemptedAt;
        return { count: 1 };
      }
      if (where.id?.in?.includes(child.id)) {
        if (child.state !== where.state) return { count: 0 };
        Object.assign(child, args.data);
        return { count: 1 };
      }
      return { count: 0 };
    });
    const findMany = vi.fn(async () => {
      if (child.state !== 'PUBLISHING') return [];
      return [
        {
          id: child.id,
          organizationId: child.organizationId,
          parentPostId: child.parentPostId,
          publishClaimedAt: child.publishClaimedAt,
          publishAttemptedAt: child.publishAttemptedAt,
          integration: { name: 'X' },
        },
      ];
    });
    const updateManyAndReturn = vi.fn(async (args: any) => {
      if (
        child.state !== 'PUBLISHING' ||
        !args.where.id.in.includes(child.id)
      ) {
        return [];
      }
      Object.assign(child, args.data);
      return [{ id: child.id }];
    });
    const repository = Object.create(
      PostsRepository.prototype
    ) as PostsRepository;
    (repository as any)._post = {
      model: { post: { findMany, updateMany, updateManyAndReturn } },
    };

    const order: string[] = [];
    const recoveryResults: any[] = [];
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async (id: string, orgId: string, runId: string) => {
        order.push('claim');
        return repository.claimForPublish(id, orgId, runId);
      }),
      markPublishAttempt: vi.fn((id: string, orgId: string) => {
        order.push('attempt');
        return repository.markPublishAttempt(id, orgId);
      }),
      postComment: vi.fn(async () => {
        order.push('comment');
        return [{ id: child.id, postId: 'c1', releaseURL: 'http://x/c1' }];
      }),
      updatePost: vi.fn(async (id: string) => {
        order.push('update');
        if (id === child.id) child.state = 'PUBLISHED';
      }),
    });
    const handler = getHandler(activity);
    const baseStep = makeStep();
    const step = {
      ...baseStep,
      sleep: vi.fn(async (id: string) => {
        if (id === 'wait-comment-delay') {
          order.push('delay');
          // The hourly stale sweep runs while the retried child is waiting on
          // its 240-minute comment delay.
          recoveryResults.push(await repository.recoverStalePublishing());
        }
      }),
    };

    await handler({
      step,
      event: runEvent({ postId: child.id }),
    });

    expect(
      step.sleep.mock.calls.some(
        ([id, ms]: any[]) => id === 'wait-comment-delay' && ms === 240 * 60000
      )
    ).toBe(true);
    expect(order).toEqual(['delay', 'claim', 'attempt', 'comment', 'update']);
    expect(recoveryResults).toEqual([{ reset: 0, flagged: [] }]);
    expect(child.state).toBe('PUBLISHED');
    expect(activity.changeState).not.toHaveBeenCalled();
  });

  it('KAN-2776 — a retried child that dies between claim and attempt stamp is flagged ERROR for retry, not reset to an unreachable QUEUE', async () => {
    const claimedAt = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'PLATFORMROOT',
      releaseURL: 'http://x/root',
    });
    const child: any = {
      id: 'post-2',
      organizationId: 'org-1',
      parentPostId: root.id,
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: claimedAt,
      publishClaimedAt: null,
      publishAttemptedAt: null,
      delay: 0,
      integration: root.integration,
    };

    const updateMany = vi.fn(async (args: any) => {
      if (args.where.id === child.id && args.where.state === 'PUBLISHING') {
        if (child.state !== 'PUBLISHING') return { count: 0 };
        child.publishAttemptedAt = args.data.publishAttemptedAt;
        return { count: 1 };
      }
      if (args.where.id?.in?.includes(child.id)) {
        if (child.state !== args.where.state) return { count: 0 };
        Object.assign(child, args.data);
        return { count: 1 };
      }
      return { count: 0 };
    });
    const findMany = vi.fn(async () => {
      if (child.state !== 'PUBLISHING') return [];
      return [
        {
          id: child.id,
          organizationId: child.organizationId,
          parentPostId: child.parentPostId,
          publishClaimedAt: child.publishClaimedAt,
          publishAttemptedAt: child.publishAttemptedAt,
          integration: { name: 'X' },
        },
      ];
    });
    const updateManyAndReturn = vi.fn(async (args: any) => {
      if (
        child.state !== 'PUBLISHING' ||
        !args.where.id.in.includes(child.id)
      ) {
        return [];
      }
      Object.assign(child, args.data);
      return [{ id: child.id }];
    });
    const repository = Object.create(
      PostsRepository.prototype
    ) as PostsRepository;
    (repository as any)._post = {
      model: { post: { findMany, updateMany, updateManyAndReturn } },
    };

    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async () => {
        child.state = 'PUBLISHING';
        child.publishClaimedAt = claimedAt;
        child.publishAttemptedAt = null;
        return 1;
      }),
      markPublishAttempt: vi.fn((id: string, orgId: string) =>
        repository.markPublishAttempt(id, orgId)
      ),
      postComment: vi.fn(async () => [
        { id: child.id, postId: 'c1', releaseURL: 'http://x/c1' },
      ]),
    });
    const handler = getHandler(activity);
    const baseStep = makeStep();
    const dyingStep = {
      ...baseStep,
      run: vi.fn(async (id: string, fn: () => any) => {
        // The run commits claim-publish (PUBLISHING) and dies before the next
        // step can stamp publishAttemptedAt.
        if (id === 'claim-publish') {
          await fn();
          throw new Error('run terminated');
        }
        return fn();
      }),
    };

    await expect(
      handler({
        step: dyingStep,
        event: runEvent({ postId: child.id }),
      })
    ).rejects.toThrow('run terminated');

    expect(child.state).toBe('PUBLISHING');
    expect(child.publishAttemptedAt).toBeNull();
    expect(activity.postComment).not.toHaveBeenCalled();

    const recovery = await repository.recoverStalePublishing();

    expect(recovery.reset).toBe(0);
    expect(recovery.flagged).toEqual([
      { id: child.id, organizationId: 'org-1', integrationName: 'X' },
    ]);
    expect(child.state).toBe('ERROR');
    expect(child.error).toContain('Publish outcome unknown');
    expect(
      updateMany.mock.calls.some(([args]: any[]) => args.data?.state === 'QUEUE')
    ).toBe(false);
  });

  it('persists provider-returned settings with the publish result', async () => {
    const settings = { __type: 'slack', channel: 'C_STORED' };
    const activity = makeActivity({
      postSocial: vi.fn(async () => [
        { postId: '1700000000.000100', releaseURL: 'http://x/1', settings },
      ]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.updatePost).toHaveBeenCalledWith(
      'post-1',
      '1700000000.000100',
      'http://x/1',
      'org-1',
      settings,
      undefined
    );
  });

  it('persists every additional release returned by a multi-story publish', async () => {
    const additionalReleases = [
      {
        postId: 'earlier-story',
        releaseURL: 'https://facebook.com/stories/earlier-story',
      },
    ];
    const activity = makeActivity({
      postSocial: vi.fn(async () => [
        {
          postId: 'final-story',
          releaseURL: 'https://facebook.com/stories/final-story',
          additionalReleases,
        },
      ]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.updatePost).toHaveBeenCalledWith(
      'post-1',
      'final-story',
      'https://facebook.com/stories/final-story',
      'org-1',
      undefined,
      additionalReleases
    );
  });

  it('0.7 — repeat events skip the claim entirely', async () => {
    const activity = makeActivity();
    const handler = getHandler(activity);
    const occurrenceDate = '2026-07-08T00:00:00.000Z';

    await handler({
      step: makeStep(),
      event: runEvent({
        postNow: true,
        repeat: true,
        occurrenceDate,
        repeatGeneration: 4,
      }),
    });

    expect(activity.claimForRepeat).toHaveBeenCalledWith(
      'post-1',
      'org-1',
      4,
      new Date(occurrenceDate)
    );
    expect(activity.claimForPublish).not.toHaveBeenCalled();
    expect(activity.postSocial).toHaveBeenCalledTimes(1);
  });

  it('does not publish when another run already claimed the repeat occurrence', async () => {
    const activity = makeActivity({ claimForRepeat: vi.fn(async () => 0) });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({ postNow: true, repeat: true, repeatGeneration: 4 }),
    });

    expect(activity.postSocial).not.toHaveBeenCalled();
    expect(activity.getPostsList).not.toHaveBeenCalled();
  });

  it('uses the persisted generation for a legacy repeat event', async () => {
    const activity = makeActivity({
      getPost: vi.fn(async () => rootPost({ repeatGeneration: 7 })),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({ postNow: true, repeat: true }),
    });

    expect(activity.claimForRepeat).toHaveBeenCalledWith(
      'post-1',
      'org-1',
      7,
      expect.any(Date)
    );
  });

  it('deleted-after-claim — an empty postSocial result ends the run quietly (no ERROR, no notify)', async () => {
    const activity = makeActivity({
      postSocial: vi.fn(async () => []),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.updatePost).not.toHaveBeenCalled();
    expect(activity.notifyPostPublished).not.toHaveBeenCalled();
    expect(
      activity.changeState.mock.calls.some((c: any[]) => c[1] === 'ERROR')
    ).toBe(false);
    expect(activity.notifyPostFailed).not.toHaveBeenCalled();
    expect(activity.sendWebhooks).not.toHaveBeenCalled();
  });

  it('rejects a provider result with status error without marking the post published', async () => {
    const activity = makeActivity({
      postSocial: vi.fn(async () => [
        {
          id: 'post-1',
          postId: '',
          releaseURL: 'https://kick.com/channel',
          status: 'error',
          error: 'Kick rejected the chat message',
        },
      ]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.updatePost).not.toHaveBeenCalled();
    expect(activity.notifyPostPublished).not.toHaveBeenCalled();
    expect(activity.notifyPostFailed).toHaveBeenCalledTimes(1);
    expect(activity.notifyPostFailed.mock.calls[0][4]).toBe(
      'Kick rejected the chat message'
    );
    const errorCalls = activity.changeState.mock.calls.filter(
      (c: any[]) => c[1] === 'ERROR'
    );
    expect(errorCalls).toHaveLength(1);
    expect(errorCalls[0][0]).toBe('post-1');
    expect(activity.sendWebhooks).not.toHaveBeenCalled();
  });

  it('KAN-1219 — a result without a platform post id fails instead of persisting PUBLISHED', async () => {
    const activity = makeActivity({
      postSocial: vi.fn(async () => [
        {
          postId: '',
          releaseURL: 'https://primal.net/e/',
          status: 'completed',
        },
      ]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.updatePost).not.toHaveBeenCalled();
    expect(activity.notifyPostPublished).not.toHaveBeenCalled();
    const errorCalls = activity.changeState.mock.calls.filter(
      (c: any[]) => c[1] === 'ERROR'
    );
    expect(errorCalls.map((c: any[]) => c[0])).toEqual(['post-1']);
    expect(activity.notifyPostFailed).toHaveBeenCalledTimes(1);
  });

  it('KAN-2726 — routes outcome_unknown to the neutral review notice instead of a publish failure', async () => {
    const activity = makeActivity({
      postSocial: vi.fn(async () => [
        {
          postId: '',
          releaseURL: '',
          status: 'outcome_unknown',
          error:
            'Publish outcome unknown: Reddit accepted the submission but did not return a post id. Verify the post on Reddit before rescheduling.',
        },
      ]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.updatePost).not.toHaveBeenCalled();
    expect(activity.notifyPostPublished).not.toHaveBeenCalled();
    expect(activity.notifyPostFailed).not.toHaveBeenCalled();
    expect(activity.notifyPostPublishOutcomeUnknown).toHaveBeenCalledTimes(1);
    expect(activity.notifyPostPublishOutcomeUnknown).toHaveBeenCalledWith(
      'org-1',
      'X',
      'post-1',
      expect.stringContaining('Publish outcome unknown')
    );
    const errorCalls = activity.changeState.mock.calls.filter(
      (c: any[]) => c[1] === 'ERROR'
    );
    expect(errorCalls).toHaveLength(1);
    expect(errorCalls[0][0]).toBe('post-1');
    expect(errorCalls[0][3]).toContain('Publish outcome unknown');
    expect(activity.savePartialPost).not.toHaveBeenCalled();
    expect(activity.sendWebhooks).not.toHaveBeenCalled();
  });

  it('KAN-2726 — preserves any already-resolved release ids on a partial outcome_unknown', async () => {
    const activity = makeActivity({
      postSocial: vi.fn(async () => [
        {
          postId: 'abc123',
          releaseURL: 'https://www.reddit.com/r/one/comments/abc123/a_title/',
          status: 'outcome_unknown',
        },
      ]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    const releaseURL =
      'https://www.reddit.com/r/one/comments/abc123/a_title/';
    expect(activity.savePartialPost).toHaveBeenCalledWith(
      'post-1',
      'abc123',
      releaseURL,
      'org-1'
    );
    expect(activity.notifyPostPublishOutcomeUnknown).toHaveBeenCalledTimes(1);
    const notifyCall =
      activity.notifyPostPublishOutcomeUnknown.mock.calls[0];
    expect(notifyCall[3]).toContain('r/one');
    expect(notifyCall[3]).toContain(releaseURL);
    expect(notifyCall[4]).toBe(releaseURL);
    const errorCalls = activity.changeState.mock.calls.filter(
      (c: any[]) => c[1] === 'ERROR'
    );
    expect(errorCalls).toHaveLength(1);
    expect(errorCalls[0][3]).toContain(releaseURL);
    expect(activity.notifyPostFailed).not.toHaveBeenCalled();
    expect(activity.updatePost).not.toHaveBeenCalled();
  });

  it('0.10 — a step-propagated RefreshTokenError (name only) reaches refresh-token', async () => {
    const refreshErr = Object.assign(new Error('x'), {
      name: 'RefreshTokenError',
    });
    const activity = makeActivity({
      postSocial: vi
        .fn()
        .mockRejectedValueOnce(refreshErr)
        .mockResolvedValue([{ postId: 'PLATFORM123', releaseURL: 'http://x/1' }]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.refreshTokenWithCause).toHaveBeenCalledTimes(1);
    expect(activity.postSocial).toHaveBeenCalledTimes(2);
  });

  it('KAN-830 — a failed token refresh marks the post ERROR and never retries the dead token', async () => {
    const refreshErr = Object.assign(new Error('revoked'), {
      name: 'RefreshTokenError',
    });
    const activity = makeActivity({
      postSocial: vi.fn().mockRejectedValue(refreshErr),
      refreshTokenWithCause: vi.fn(async () => false),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.refreshTokenWithCause).toHaveBeenCalledTimes(1);
    expect(activity.changeState).toHaveBeenCalledWith(
      'post-1',
      'ERROR',
      'org-1',
      refreshErr,
      expect.any(Array)
    );
    // The channel-level reconnect notification is RefreshIntegrationService's
    // job; publishing only fails the post.
    expect(activity.notifyPostFailed).not.toHaveBeenCalled();
  });

  it('2.5 — the refresh-token step output carries no token values', async () => {
    const refreshErr = Object.assign(new Error('x'), {
      name: 'RefreshTokenError',
    });
    const activity = makeActivity({
      postSocial: vi
        .fn()
        .mockRejectedValueOnce(refreshErr)
        .mockResolvedValue([
          { postId: 'PLATFORM123', releaseURL: 'http://x/1' },
        ]),
      refreshTokenWithCause: vi.fn(async () => ({
        accessToken: 'SECRET-ACCESS',
        refreshToken: 'SECRET-REFRESH',
        expiresIn: 3600,
      })),
    });

    // capture each step's serialized output by id
    const outputs: Record<string, any> = {};
    const step = {
      run: vi.fn(async (id: string, fn: () => any) => {
        const out = await fn();
        outputs[id] = out;
        return out;
      }),
      sleep: vi.fn(async () => {}),
      sendEvent: vi.fn(async () => {}),
    };
    const handler = getHandler(activity);

    await handler({ step, event: runEvent() });

    const refreshOut = outputs['refresh-token'];
    expect(refreshOut).toBeDefined();
    // non-secret signal only — no token values in step state
    expect(refreshOut.accessToken).toBeUndefined();
    expect(refreshOut.refreshToken).toBeUndefined();
    expect(JSON.stringify(refreshOut)).not.toContain('SECRET');
    expect(refreshOut.refreshed).toBe(true);
    expect(refreshOut.expiresIn).toBe(3600);
    // the retry still publishes (re-reading the DB-persisted rotated token)
    expect(activity.postSocial).toHaveBeenCalledTimes(2);
  });

  it.each(['x', 'threads', 'bluesky'])('publishes the %s thread finisher after the final normal reply', async (providerIdentifier) => {
    const root = rootPost({
      settings: JSON.stringify({
        active_thread_finisher: true,
        thread_finisher: 'Closing post',
      }),
      integration: {
        ...rootPost().integration,
        providerIdentifier,
      },
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      delay: 30,
      integration: root.integration,
    };
    const activity = makeActivity({
      getPost: vi.fn(async () => root),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postThreadFinisher: vi.fn(async () => [
        { postId: 'FINISHER', releaseURL: 'http://x/finisher' },
      ]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(activity.postThreadFinisher).toHaveBeenCalledWith(
      'PLATFORM123',
      'PLATFORMC',
      root.integration,
      root
    );
    const stepIds = step.run.mock.calls.map(([id]) => id);
    expect(stepIds.indexOf('post-thread-finisher')).toBeGreaterThan(
      stepIds.indexOf('post-comment')
    );
    expect(stepIds.indexOf('post-thread-finisher')).toBeLessThan(
      stepIds.indexOf('post-first-comment')
    );
  });

  it('links a root-only thread finisher to the root post', async () => {
    const root = rootPost({
      settings: JSON.stringify({
        active_thread_finisher: true,
        thread_finisher: 'Closing post',
      }),
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => root),
      getPostsList: vi.fn(async () => [root]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.postThreadFinisher).toHaveBeenCalledWith(
      'PLATFORM123',
      undefined,
      root.integration,
      root
    );
  });

  it('continues side effects and recurrence when a root-only thread finisher fails', async () => {
    const root = rootPost({
      settings: JSON.stringify({
        active_thread_finisher: true,
        thread_finisher: 'Closing post',
        firstComment: 'First comment',
      }),
      intervalInDays: 7,
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => root),
      getPostsList: vi.fn(async () => [root]),
      postThreadFinisher: vi.fn(async () => {
        throw new Error('Duplicate finisher');
      }),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(activity.notifyPostFailed).toHaveBeenCalledTimes(1);
    expect(activity.notifyPostFailed).toHaveBeenCalledWith(
      'org-1',
      'X',
      'post-1',
      'comment',
      'Duplicate finisher'
    );
    const stepIds = step.run.mock.calls.map(([id]) => id);
    expect(stepIds).toContain('notify-thread-finisher-failed');
    expect(stepIds).toContain('post-first-comment');
    expect(stepIds).toContain('internal-plugs');
    expect(stepIds).toContain('global-plugs');
    expect(activity.postFirstComment).toHaveBeenCalledTimes(1);
    expect(activity.sendWebhooks).toHaveBeenCalledTimes(1);
    expect(step.sendEvent).toHaveBeenCalledWith(
      'repeat-post-0',
      expect.objectContaining({ name: 'post/publish' })
    );
    expect(
      activity.changeState.mock.calls.some((call: any[]) => call[1] === 'ERROR')
    ).toBe(false);
  });

  it('KAN-789 — a failed refresh for a delayed comment marks only the child ERROR', async () => {
    const root = rootPost();
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      delay: 5,
      integration: root.integration,
    };
    const refreshErr = Object.assign(new Error('token revoked'), {
      name: 'RefreshTokenError',
    });
    const activity = makeActivity({
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postComment: vi.fn(async () => {
        throw refreshErr;
      }),
      refreshTokenWithCause: vi.fn(async () => false),
      updatePost: vi.fn(async (id: string) => {
        if (id === root.id) {
          root.state = 'PUBLISHED';
        }
      }),
      changeState: vi.fn(async (id: string, state: string) => {
        const post = id === root.id ? root : child;
        post.state = state;
      }),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(root.state).toBe('PUBLISHED');
    expect(child.state).toBe('ERROR');
    expect(activity.changeState).toHaveBeenCalledWith(
      child.id,
      'ERROR',
      'org-1',
      refreshErr,
      [child]
    );
    expect(activity.refreshTokenWithCause).toHaveBeenCalledWith(
      root.integration,
      'token revoked'
    );
    expect(step.run).toHaveBeenCalledWith(
      'mark-error-refresh-failed',
      expect.any(Function)
    );
  });

  it('KAN-789 — a failed refresh on a delayed comment still runs the post-loop for the live root', async () => {
    const root = rootPost({ intervalInDays: 1 });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      delay: 0,
      integration: root.integration,
    };
    const refreshErr = Object.assign(new Error('token revoked'), {
      name: 'RefreshTokenError',
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => root),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postComment: vi.fn(async () => {
        throw refreshErr;
      }),
      refreshTokenWithCause: vi.fn(async () => false),
      updatePost: vi.fn(async (id: string) => {
        if (id === root.id) {
          root.state = 'PUBLISHED';
        }
      }),
      changeState: vi.fn(async (id: string, state: string) => {
        const post = id === root.id ? root : child;
        post.state = state;
      }),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    const errorCalls = activity.changeState.mock.calls.filter(
      (c: any[]) => c[1] === 'ERROR'
    );
    expect(errorCalls.map((c: any[]) => c[0])).toEqual(['post-2']);
    expect(root.state).toBe('PUBLISHED');
    expect(child.state).toBe('ERROR');
    // The live root still gets its webhooks and schedules the next recurrence.
    expect(activity.sendWebhooks).toHaveBeenCalledWith(
      'post-1',
      'org-1',
      'int-1'
    );
    expect(step.sendEvent).toHaveBeenCalledWith(
      'repeat-post-0',
      expect.objectContaining({ name: 'post/publish' })
    );
  });

  it('2.3 — a mid-thread failure keeps the root PUBLISHED, notifies, and still sends webhooks', async () => {
    const root = rootPost();
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      delay: 0,
      integration: root.integration,
    };
    const activity = makeActivity({
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postComment: vi.fn(async () => {
        throw new Error('boom'); // generic (non-refresh) failure on the 2nd item
      }),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    // only the failed child is flipped ERROR; the root is never marked ERROR
    const errorCalls = activity.changeState.mock.calls.filter(
      (c: any[]) => c[1] === 'ERROR'
    );
    expect(errorCalls.map((c: any[]) => c[0])).toEqual(['post-2']);
    expect(
      activity.changeState.mock.calls.some(
        (c: any[]) => c[0] === 'post-1' && c[1] === 'ERROR'
      )
    ).toBe(false);
    // always notify on failure, tagged as a comment failure
    expect(activity.notifyPostFailed).toHaveBeenCalledTimes(1);
    expect(activity.notifyPostFailed.mock.calls[0][3]).toBe('comment');
    // webhooks for the live root still run
    expect(activity.sendWebhooks).toHaveBeenCalledTimes(1);
  });

  it('KAN-938 — a genuine publish failure still marks the post ERROR and notifies', async () => {
    const activity = makeActivity({
      postSocial: vi.fn(async () => {
        throw new Error('provider rejected');
      }),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.updatePost).not.toHaveBeenCalled();
    expect(activity.changeState).toHaveBeenCalledWith(
      'post-1',
      'ERROR',
      'org-1',
      expect.any(Error),
      expect.any(Array)
    );
    expect(activity.notifyPostFailed).toHaveBeenCalledTimes(1);
  });

  it('redacts credentials from a provider failure before notifying post-failed', async () => {
    const activity = makeActivity({
      postSocial: vi.fn(async () => {
        throw new Error(
          'Outbound request to https://graph.facebook.com/v20.0/video-1?fields=status&access_token=live-secret timed out after 30000ms'
        );
      }),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.notifyPostFailed).toHaveBeenCalledTimes(1);
    const notifiedMessage = activity.notifyPostFailed.mock.calls[0][4];
    expect(notifiedMessage).not.toContain('live-secret');
    expect(notifiedMessage).toContain('access_token=[REDACTED]');
  });

  it('redacts access_token before persisting the error or notifying on publish failure', async () => {
    const activity = makeActivity({
      postSocial: vi.fn(async () => {
        throw new Error(
          'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 timed out after 30000ms'
        );
      }),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    const failedCall = activity.notifyPostFailed.mock.calls[0];
    expect(failedCall[4]).not.toContain('SECRET123');
    expect(failedCall[4]).toContain('access_token=[REDACTED]');
    const errorStateCall = activity.changeState.mock.calls.find(
      (c: any[]) => c[1] === 'ERROR'
    );
    expect(JSON.stringify(errorStateCall)).not.toContain('SECRET123');
    expect(JSON.stringify(errorStateCall)).toContain('access_token=[REDACTED]');
  });

  it('2.4 — send-webhooks receives the internal post id, not the platform release id', async () => {
    const activity = makeActivity();
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.sendWebhooks).toHaveBeenCalledWith(
      'post-1',
      'org-1',
      'int-1'
    );
  });

  it('KAN-938 — a notify-published failure after publishing keeps the post PUBLISHED and sends no failure notification', async () => {
    let state = 'QUEUE';
    const activity = makeActivity({
      updatePost: vi.fn(async () => {
        state = 'PUBLISHED';
      }),
      notifyPostPublished: vi.fn(async () => {
        throw new Error('event api unavailable');
      }),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    // post-social + update-post completed; only the side-effect notification failed
    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.updatePost).toHaveBeenCalledTimes(1);
    expect(state).toBe('PUBLISHED');
    expect(
      activity.changeState.mock.calls.some((c: any[]) => c[1] === 'ERROR')
    ).toBe(false);
    expect(activity.notifyPostFailed).not.toHaveBeenCalled();
    // the live root still gets its post-loop side effects
    expect(activity.sendWebhooks).toHaveBeenCalledTimes(1);
  });

  it('KAN-938 — a terminal update-post failure retries the write in record-published and never marks the live post ERROR', async () => {
    let state = 'PUBLISHING';
    const activity = makeActivity({
      updatePost: vi
        .fn()
        .mockRejectedValueOnce(new Error('db unavailable'))
        .mockImplementation(async () => {
          state = 'PUBLISHED';
        }),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    // A rethrown StepError would be final and leave the row PUBLISHING for the
    // stale-claim recovery to flag ERROR, so the write is retried in a new step.
    await expect(handler({ step, event: runEvent() })).resolves.toBeUndefined();

    expect(step.run).toHaveBeenCalledWith('record-published', expect.any(Function));
    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.updatePost).toHaveBeenCalledTimes(2);
    expect(state).toBe('PUBLISHED');
    expect(
      activity.changeState.mock.calls.some((c: any[]) => c[1] === 'ERROR')
    ).toBe(false);
    expect(activity.notifyPostFailed).not.toHaveBeenCalled();
    expect(activity.sendWebhooks).toHaveBeenCalledTimes(1);
  });

  it('4.4c — a duplicate event on a PUBLISHED post returns without marking ERROR', async () => {
    const activity = makeActivity({
      getPost: vi.fn(async () => rootPost({ state: 'PUBLISHED' })),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.claimForPublish).not.toHaveBeenCalled();
    expect(
      activity.changeState.mock.calls.some((c: any[]) => c[1] === 'ERROR')
    ).toBe(false);
  });

  it('KAN-442 — a duplicate event on a PUBLISHING post leaves the in-flight run alone', async () => {
    const activity = makeActivity({
      getPost: vi.fn(async () => rootPost({ state: 'PUBLISHING' })),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.claimForPublish).not.toHaveBeenCalled();
    expect(activity.postSocial).not.toHaveBeenCalled();
    expect(activity.changeState).not.toHaveBeenCalled();
    expect(activity.notifyPostFailed).not.toHaveBeenCalled();
  });

  it('4.4d — records the first-comment marker by merging against FRESH settings', async () => {
    const publishDate = '2026-07-01T00:00:00.000Z';
    const snapshot = rootPost({
      publishDate,
      settings: JSON.stringify({ firstComment: 'hi' }),
    });
    const fresh = rootPost({
      publishDate,
      settings: JSON.stringify({ firstComment: 'hi', laterEdit: 'yes' }),
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => fresh), // firstPost + record-step re-read
      getPostsList: vi.fn(async () => [snapshot]), // pre-publish snapshot
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.updatePostSettings).toHaveBeenCalledTimes(1);
    const [id, json] = activity.updatePostSettings.mock.calls[0];
    expect(id).toBe('post-1');
    const merged = JSON.parse(json);
    expect(merged.laterEdit).toBe('yes'); // merged against fresh, not snapshot
    expect(merged.firstCommentId).toBe('FC');
    expect(merged.firstCommentPostedAt).toBeDefined();
    // The occurrence marker scopes idempotency to this publishing occurrence.
    expect(merged.firstCommentOccurrenceDate).toBe(publishDate);
    // The comment call must carry the post's settings — providers like Discord
    // need settings.channel to target the comment's parent channel.
    expect(activity.postFirstComment).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'hi',
      expect.objectContaining({ firstComment: 'hi' }),
      expect.any(String)
    );
  });

  it('KAN-1087 — a recurring occurrence posts its first comment after an earlier occurrence marked it', async () => {
    const previousOccurrence = '2026-07-01T00:00:00.000Z';
    const currentOccurrence = '2026-07-02T00:00:00.000Z';
    const post = rootPost({
      publishDate: previousOccurrence,
      intervalInDays: 1,
      settings: JSON.stringify({
        firstComment: 'Details',
        firstCommentId: 'PREVIOUS-COMMENT',
        firstCommentReleaseURL: 'http://x/old-comment',
        firstCommentPostedAt: '2026-07-01T12:00:00.000Z',
        firstCommentOccurrenceDate: previousOccurrence,
      }),
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({
        postNow: true,
        repeat: true,
        occurrenceDate: currentOccurrence,
      }),
    });

    // The earlier occurrence's marker must not suppress this occurrence.
    expect(activity.postFirstComment).toHaveBeenCalledTimes(1);
    expect(activity.updatePostSettings).toHaveBeenCalledTimes(1);
    const merged = JSON.parse(activity.updatePostSettings.mock.calls[0][1]);
    expect(merged.firstCommentId).toBe('FC');
    expect(merged.firstCommentOccurrenceDate).toBe(currentOccurrence);
  });

  it('KAN-1087 — a legacy marker without an occurrence date does not suppress a recurrence', async () => {
    const currentOccurrence = '2026-07-02T00:00:00.000Z';
    const post = rootPost({
      publishDate: '2026-07-01T00:00:00.000Z',
      intervalInDays: 1,
      settings: JSON.stringify({
        firstComment: 'Details',
        firstCommentId: 'PREVIOUS-COMMENT',
        firstCommentPostedAt: '2026-07-01T12:00:00.000Z',
      }),
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({
        postNow: true,
        repeat: true,
        occurrenceDate: currentOccurrence,
      }),
    });

    expect(activity.postFirstComment).toHaveBeenCalledTimes(1);
  });

  it('KAN-1087 — replaying the same recurring occurrence stays idempotent', async () => {
    const currentOccurrence = '2026-07-02T00:00:00.000Z';
    const post = rootPost({
      publishDate: '2026-07-01T00:00:00.000Z',
      intervalInDays: 1,
      settings: JSON.stringify({
        firstComment: 'Details',
        firstCommentId: 'CURRENT-COMMENT',
        firstCommentPostedAt: '2026-07-02T12:00:00.000Z',
        firstCommentOccurrenceDate: currentOccurrence,
      }),
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({
        postNow: true,
        repeat: true,
        occurrenceDate: currentOccurrence,
      }),
    });

    expect(activity.postFirstComment).not.toHaveBeenCalled();
    expect(activity.updatePostSettings).not.toHaveBeenCalled();
  });

  it('KAN-1087 — a retried recurring occurrence posts its first comment after an earlier occurrence marked it', async () => {
    const earlierOccurrence = '2026-07-01T00:00:00.000Z';
    // Retry re-queues the occurrence as a plain publish with a fresh publishDate.
    const retryPublishDate = '2026-07-02T00:00:00.000Z';
    const post = rootPost({
      publishDate: retryPublishDate,
      intervalInDays: 1,
      settings: JSON.stringify({
        firstComment: 'Details',
        firstCommentId: 'PREVIOUS-COMMENT',
        firstCommentReleaseURL: 'http://x/old-comment',
        firstCommentPostedAt: '2026-07-01T12:00:00.000Z',
        firstCommentOccurrenceDate: earlierOccurrence,
      }),
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    // A retried occurrence is a new occurrence even though it is not a repeat
    // event, so the previous occurrence's marker must not suppress the comment.
    expect(activity.postFirstComment).toHaveBeenCalledTimes(1);
    expect(activity.updatePostSettings).toHaveBeenCalledTimes(1);
    const merged = JSON.parse(activity.updatePostSettings.mock.calls[0][1]);
    expect(merged.firstCommentId).toBe('FC');
    expect(merged.firstCommentOccurrenceDate).toBe(retryPublishDate);
  });

  it('KAN-1087 — non-recurring posts still suppress an already-recorded first comment', async () => {
    const post = rootPost({
      publishDate: '2026-07-01T00:00:00.000Z',
      settings: JSON.stringify({
        firstComment: 'Details',
        firstCommentId: 'EXISTING-COMMENT',
        firstCommentPostedAt: '2026-07-01T12:00:00.000Z',
      }),
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.postFirstComment).not.toHaveBeenCalled();
    expect(activity.updatePostSettings).not.toHaveBeenCalled();
  });

  it('4.4d — a failed marker write is surfaced (not swallowed) but the post stays published', async () => {
    const withComment = rootPost({
      settings: JSON.stringify({ firstComment: 'hi' }),
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => withComment),
      getPostsList: vi.fn(async () => [withComment]),
      updatePostSettings: vi.fn(async () => {
        throw new Error('write failed');
      }),
    });
    const handler = getHandler(activity);

    await expect(
      handler({ step: makeStep(), event: runEvent() })
    ).rejects.toThrow('write failed');
    // the post itself published before the marker write
    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.notifyPostPublished).toHaveBeenCalledTimes(1);
  });

  it('4.4f — repeat-post carries the next occurrence and uses its id', async () => {
    const post = rootPost({ intervalInDays: 1 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(step.sendEvent).toHaveBeenCalledTimes(1);
    const [, payload] = step.sendEvent.mock.calls[0] as unknown as [
      unknown,
      any
    ];
    const nextOccurrence = new Date(post.publishDate);
    nextOccurrence.setUTCDate(nextOccurrence.getUTCDate() + 1);
    expect(payload.id).toBe(
      `post_post-1_repeat_0_${nextOccurrence.getTime()}`
    );
    expect(payload.data.repeat).toBe(true);
    expect(payload.data.postNow).toBe(true);
    expect(payload.data.occurrenceDate).toBe(nextOccurrence.toISOString());
    expect(payload.data.repeatGeneration).toBe(0);
  });

  it('KAN-163 — repeat-post works on the slimmed getPostsList shape, not a raw row', async () => {
    const full = rootPost({ intervalInDays: 1 });
    // The worker never sees the Prisma row: getPostsList strips heavy and
    // secret fields before the post enters Inngest step state. Build that real
    // shape here instead of an unslimmed fixture so a dropped field fails.
    const realActivity = new PostActivity(
      { getPostsRecursively: vi.fn(async () => [full]) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { getSubscription: vi.fn(async () => ({ id: 'sub-1' })) } as any,
      {} as any,
      {} as any,
      {} as any
    );
    const [slimmed] = await realActivity.getPostsList('org-1', 'post-1');
    expect(slimmed.createdAt).toEqual(full.createdAt);

    const handler = getHandler(
      makeActivity({
        getPost: vi.fn(async () => slimmed),
        getPostsList: vi.fn(async () => [slimmed]),
      })
    );
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(step.sendEvent).toHaveBeenCalledTimes(1);
    const [, payload] = step.sendEvent.mock.calls[0] as unknown as [
      unknown,
      any
    ];
    const nextOccurrence = new Date(full.publishDate);
    nextOccurrence.setUTCDate(nextOccurrence.getUTCDate() + 1);
    expect(payload.id).toBe(
      `post_post-1_repeat_0_${nextOccurrence.getTime()}`
    );
    expect(payload.data.repeat).toBe(true);
  });

  it('KAN-635 — a stored negative repeat interval publishes once and never sends repeat-post', async () => {
    const post = rootPost({ intervalInDays: -3 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.notifyPostPublished).toHaveBeenCalledTimes(1);
    const repeatSends = step.sendEvent.mock.calls.filter(([id]: [string]) =>
      id.startsWith('repeat-post-')
    );
    expect(repeatSends).toHaveLength(0);
  });

  it('KAN-635 — a negative interval keeps the plug step ids of the release list shape', async () => {
    // A negative interval must not remove the repeat-post slot: doing so would
    // shift every plug down one index and renumber the step ids of an in-flight
    // v1.6.0/release run whose memoized steps are keyed by that index.
    const post = rootPost({ intervalInDays: -3 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
      globalPlugs: vi.fn(async () => [
        { type: 'global', plugId: 'plug-a', delay: 60_000, totalRuns: 1 },
      ]),
      processPlug: vi.fn(async () => true),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    const sleepIds = step.sleep.mock.calls.map(([id]: [string]) => id);
    expect(sleepIds).toContain('wait-plug-delay-0');
    expect(sleepIds).toContain('wait-plug-delay-1');

    const runIds = step.run.mock.calls.map(([id]: [string]) => id);
    expect(runIds).toContain('process-global-plug-1');
    expect(runIds).not.toContain('process-global-plug-0');
    expect(activity.processPlug).toHaveBeenCalledTimes(1);
    expect(step.sendEvent).not.toHaveBeenCalled();
  });

  it('KAN-635 — a stored zero repeat interval publishes once and never sends repeat-post', async () => {
    const post = rootPost({ intervalInDays: 0 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(step.sendEvent).not.toHaveBeenCalled();
  });

  it('KAN-635 — a positive repeat interval still sends repeat-post', async () => {
    const post = rootPost({ intervalInDays: 7 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    const repeatSends = step.sendEvent.mock.calls.filter(([id]: [string]) =>
      id.startsWith('repeat-post-')
    );
    expect(repeatSends).toHaveLength(1);
    expect(repeatSends[0][1].data).toEqual(
      expect.objectContaining({ repeat: true, postNow: true })
    );
  });

  it('KAN-635 — a stored negative repeat interval publishes once and never sends repeat-post', async () => {
    const post = rootPost({ intervalInDays: -3 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.notifyPostPublished).toHaveBeenCalledTimes(1);
    const repeatSends = step.sendEvent.mock.calls.filter(([id]: [string]) =>
      id.startsWith('repeat-post-')
    );
    expect(repeatSends).toHaveLength(0);
  });

  it('KAN-635 — a stored zero repeat interval publishes once and never sends repeat-post', async () => {
    const post = rootPost({ intervalInDays: 0 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(step.sendEvent).not.toHaveBeenCalled();
  });

  it('KAN-635 — a positive repeat interval still sends repeat-post', async () => {
    const post = rootPost({ intervalInDays: 7 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    const repeatSends = step.sendEvent.mock.calls.filter(([id]: [string]) =>
      id.startsWith('repeat-post-')
    );
    expect(repeatSends).toHaveLength(1);
    expect(repeatSends[0][1].data).toEqual(
      expect.objectContaining({ repeat: true, postNow: true })
    );
  });

  it('resumed repeat-post advances from the scheduled occurrence cursor', async () => {
    const post = rootPost({
      publishDate: '2026-07-01T00:00:00.000Z',
      intervalInDays: 7,
    });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();
    const scheduledAt = '2026-07-08T00:00:00.000Z';

    await handler({
      step,
      event: runEvent({
        postNow: true,
        repeat: true,
        scheduledAt,
        occurrenceDate: scheduledAt,
      }),
    });

    const [, payload] = step.sendEvent.mock.calls[0] as unknown as [
      unknown,
      any
    ];
    expect(payload.data.occurrenceDate).toBe('2026-07-15T00:00:00.000Z');
    expect(payload.id).toBe(
      `post_post-1_repeat_0_${Date.parse('2026-07-15T00:00:00.000Z')}`
    );
  });

  it('KAN-1472 — repeat occurrences pass the occurrence date, not the row publishDate, to every publish step', async () => {
    const publishDate = '2026-07-01T00:00:00.000Z';
    const occurrenceDate = '2026-07-08T00:00:00.000Z';
    const root = rootPost({
      publishDate,
      settings: JSON.stringify({ firstComment: 'hi' }),
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      delay: 0,
      integration: root.integration,
    };
    const activity = makeActivity({
      getPost: vi.fn(async () => root),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({
        postNow: true,
        repeat: true,
        occurrenceDate,
      }),
    });

    expect(activity.postSocial).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      occurrenceDate
    );
    expect(activity.postComment).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.anything(),
      expect.anything(),
      occurrenceDate
    );
    expect(activity.postFirstComment).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'hi',
      expect.objectContaining({ firstComment: 'hi' }),
      occurrenceDate
    );
  });

  it('4.4f — repeat-post id is stable across retries of the same occurrence', async () => {
    const post = rootPost({ intervalInDays: 1 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const event = runEvent({ occurrenceDate: '2026-07-02T00:00:00.000Z' });

    const run = async () => {
      const step = makeStep();
      await handler({ step, event });
      const [, payload] = step.sendEvent.mock.calls[0] as unknown as [
        unknown,
        any
      ];
      return payload.id;
    };

    const firstId = await run();
    const secondId = await run();
    expect(firstId).toBe(secondId);
  });

  it('keeps a post queued without side effects when the organization is paused at fire time', async () => {
    const activity = makeActivity({
      isOrganizationPaused: vi.fn(async () => true),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.claimForPublish).not.toHaveBeenCalled();
    expect(activity.postSocial).not.toHaveBeenCalled();
    expect(activity.changeState).not.toHaveBeenCalled();
  });

  it('does not publish a repeat while paused', async () => {
    const activity = makeActivity({
      isOrganizationPaused: vi.fn(async () => true),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({ postNow: true, repeat: true }),
    });

    expect(activity.postSocial).not.toHaveBeenCalled();
    expect(activity.claimForPublish).not.toHaveBeenCalled();
  });

  it('waits for resume before posting a first comment without replaying the root', async () => {
    const post = rootPost({ settings: JSON.stringify({ firstComment: 'hello' }) });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
      isOrganizationPaused: vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({ step, event: runEvent() });

    expect(step.waitForEvent).toHaveBeenCalledWith(
      'wait-for-resume-first-comment',
      expect.objectContaining({ event: 'post/resume' })
    );
    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.postFirstComment).toHaveBeenCalledTimes(1);
  });

  it('4.4f — different occurrences never reuse an event id', async () => {
    const post = rootPost({ intervalInDays: 1 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);

    const run = async (occurrenceDate: string) => {
      const step = makeStep();
      await handler({ step, event: runEvent({ occurrenceDate }) });
      const [, payload] = step.sendEvent.mock.calls[0] as unknown as [
        unknown,
        any
      ];
      return payload.id;
    };

    const firstId = await run('2026-07-02T00:00:00.000Z');
    const secondId = await run('2026-07-03T00:00:00.000Z');
    expect(firstId).not.toBe(secondId);
  });

  it('4.4f — a repeat chains occurrenceDate so consecutive occurrences stay distinct', async () => {
    const post = rootPost({ intervalInDays: 1 });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);

    const run = async (event: any) => {
      const step = makeStep();
      await handler({ step, event });
      const [, payload] = step.sendEvent.mock.calls[0] as unknown as [
        unknown,
        any
      ];
      return payload;
    };

    const first = await run(
      runEvent({ occurrenceDate: '2026-07-02T00:00:00.000Z' })
    );
    // Feed the first event's data back in, the way Inngest queues the next run.
    const second = await run({ data: first.data });

    expect(second.data.occurrenceDate).toBe('2026-07-04T00:00:00.000Z');
    expect(second.id).toBe(
      `post_post-1_repeat_0_${Date.parse('2026-07-04T00:00:00.000Z')}`
    );
    expect(second.id).not.toBe(first.id);
  });

  it('KAN-2387 — persists partial comment successes and unfinished targets before marking the child ERROR', async () => {
    const root = rootPost({
      integration: {
        ...rootPost().integration,
        providerIdentifier: 'reddit',
        name: 'Reddit',
      },
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      delay: 0,
      settings: JSON.stringify({ subreddit: ['a', 'b'] }),
      integration: root.integration,
    };
    const partialError = new SocialPostPartialError(
      'reddit',
      [
        {
          id: child.id,
          postId: 'c1',
          releaseURL: 'http://reddit/c1',
          status: 'published',
        },
      ],
      2,
      undefined,
      'Reddit published the comment on an earlier subreddit, but a later one failed (1 of 2 subreddits succeeded)'
    );
    const activity = makeActivity({
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postSocial: vi.fn(async () => [
        { id: root.id, postId: 'a,b', releaseURL: 'http://a,http://b' },
      ]),
      postComment: vi.fn(async () => {
        throw partialError;
      }),
      savePartialPost: vi.fn(async () => {}),
    });
    const handler = getHandler(activity);

    await handler({ step: makeSerializingStep(), event: runEvent() });

    expect(activity.postComment).toHaveBeenCalledTimes(1);
    expect(activity.updatePostSettings).toHaveBeenCalledWith(
      child.id,
      expect.any(String),
      'org-1'
    );
    const savedSettings = JSON.parse(
      activity.updatePostSettings.mock.calls[0][1]
    );
    expect(savedSettings.subreddit).toEqual(['a', 'b']);
    expect(savedSettings.__postmillPartialCommentRetry).toEqual({
      pendingPostId: 'b',
      completedPostId: 'c1',
      completedReleaseURL: 'http://reddit/c1',
      completedCount: 1,
      totalTargets: 2,
    });
    expect(activity.savePartialPost).toHaveBeenCalledWith(
      child.id,
      'c1',
      'http://reddit/c1',
      'org-1'
    );
    expect(activity.updatePost).not.toHaveBeenCalledWith(
      child.id,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
    expect(activity.changeState).toHaveBeenCalledWith(
      child.id,
      'ERROR',
      'org-1',
      expect.objectContaining({
        name: 'SocialPostPartialError',
        message: partialError.message,
        responses: partialError.responses,
        totalTargets: 2,
      }),
      [child]
    );
  });

  it('KAN-2387 — retries only unfinished Reddit comment targets and merges the completed ones', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'a,b',
      releaseURL: 'http://a,http://b',
      integration: {
        ...rootPost().integration,
        providerIdentifier: 'reddit',
        name: 'Reddit',
      },
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 0,
      settings: JSON.stringify({
        subreddit: ['a', 'b'],
        __postmillPartialCommentRetry: {
          pendingPostId: 'b',
          completedPostId: 'c1',
          completedReleaseURL: 'http://reddit/c1',
          completedCount: 1,
          totalTargets: 2,
        },
      }),
      integration: root.integration,
    };
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postComment: vi.fn(async () => [
        { id: child.id, postId: 'c2', releaseURL: 'http://reddit/c2' },
      ]),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({ postId: child.id }),
    });

    expect(activity.postSocial).not.toHaveBeenCalled();
    expect(activity.postComment).toHaveBeenCalledWith(
      'b',
      undefined,
      root.integration,
      [child],
      expect.any(String)
    );
    expect(activity.updatePost).toHaveBeenCalledWith(
      child.id,
      'c1,c2',
      'http://reddit/c1,http://reddit/c2',
      'org-1',
      { subreddit: ['a', 'b'] },
      undefined
    );
    expect(activity.changeState).not.toHaveBeenCalledWith(
      child.id,
      'ERROR',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it('KAN-2387 — a successful child retry skips root post-loop side effects and first comments', async () => {
    const rootPublishDate = '2026-07-01T00:00:00.000Z';
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'a,b',
      releaseURL: 'http://a,http://b',
      publishDate: rootPublishDate,
      intervalInDays: 3,
      settings: JSON.stringify({
        firstComment: 'Root first comment',
        firstCommentId: 'FC-ROOT',
        firstCommentPostedAt: '2026-07-01T00:05:00.000Z',
        firstCommentOccurrenceDate: rootPublishDate,
      }),
      integration: {
        ...rootPost().integration,
        providerIdentifier: 'reddit',
        name: 'Reddit',
      },
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: '2026-07-03T00:00:00.000Z',
      delay: 0,
      settings: JSON.stringify({
        subreddit: ['a', 'b'],
        __postmillPartialCommentRetry: {
          pendingPostId: 'b',
          completedPostId: 'c1',
          completedReleaseURL: 'http://reddit/c1',
          completedCount: 1,
          totalTargets: 2,
        },
      }),
      integration: root.integration,
    };
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postComment: vi.fn(async () => [
        { id: child.id, postId: 'c2', releaseURL: 'http://reddit/c2' },
      ]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    await handler({
      step,
      event: runEvent({ postId: child.id }),
    });

    // The retried child comments under the root occurrence timestamp, not the
    // retry's fresh publishDate.
    expect(activity.postComment).toHaveBeenCalledWith(
      'b',
      undefined,
      root.integration,
      [child],
      rootPublishDate
    );
    // Root-level side effects already ran in the original publish run.
    expect(activity.postFirstComment).not.toHaveBeenCalled();
    expect(activity.updatePostSettings).not.toHaveBeenCalled();
    expect(activity.sendWebhooks).not.toHaveBeenCalled();
    expect(activity.internalPlugs).not.toHaveBeenCalled();
    expect(activity.globalPlugs).not.toHaveBeenCalled();
    expect(
      step.sendEvent.mock.calls.some((c: any[]) =>
        String(c[0]).startsWith('repeat-post-')
      )
    ).toBe(false);
    // The completed thread still gets its finisher.
    expect(activity.postThreadFinisher).toHaveBeenCalledTimes(1);
  });

  it('KAN-2773 — claims and stamps a trailing thread child after a resumed child retry', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'PLATFORMROOT',
      releaseURL: 'http://x/root',
    });
    const child2: any = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 0,
      integration: root.integration,
    };
    const child3: any = {
      id: 'post-3',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 0,
      integration: root.integration,
    };
    const order: string[] = [];
    const claimChild = (id: string) => {
      const child = id === child2.id ? child2 : id === child3.id ? child3 : null;
      if (!child || child.state !== 'QUEUE') return 0;
      child.state = 'PUBLISHING';
      order.push(`claim:${id}`);
      return 1;
    };
    const activity = makeActivity({
      getPost: vi.fn(async () => child2),
      getPostsList: vi.fn(async () => [root, child2, child3]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async (id: string) =>
        id === child2.id ? claimChild(id) : 0
      ),
      claimChildForPublish: vi.fn(async (id: string) =>
        id === child3.id ? claimChild(id) : 0
      ),
      markPublishAttempt: vi.fn(async (id: string) => {
        order.push(`attempt:${id}`);
        return 1;
      }),
      postComment: vi.fn(async (_rootId: any, _lastId: any, _i: any, [post]: any) => {
        order.push(`comment:${post.id}`);
        return [
          {
            id: post.id,
            postId: `platform-${post.id}`,
            releaseURL: `http://x/${post.id}`,
          },
        ];
      }),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent({ postId: child2.id }) });

    expect(activity.claimForPublish).toHaveBeenCalledWith(
      child2.id,
      'org-1',
      undefined
    );
    expect(activity.claimChildForPublish).toHaveBeenCalledWith(
      child3.id,
      'org-1',
      undefined
    );
    expect(activity.claimForPublish).not.toHaveBeenCalledWith(
      child3.id,
      'org-1',
      undefined
    );
    expect(activity.markPublishAttempt).toHaveBeenCalledWith(child2.id, 'org-1');
    expect(activity.markPublishAttempt).toHaveBeenCalledWith(child3.id, 'org-1');
    expect(order).toEqual([
      `claim:${child2.id}`,
      `attempt:${child2.id}`,
      `comment:${child2.id}`,
      `claim:${child3.id}`,
      `attempt:${child3.id}`,
      `comment:${child3.id}`,
    ]);
  });

  it('KAN-2773 — a trailing child that dies after posting is flagged ERROR by stale recovery', async () => {
    const claimedAt = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'PLATFORMROOT',
      releaseURL: 'http://x/root',
      publishDate: claimedAt.toISOString(),
    });
    const child2: any = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: claimedAt.toISOString(),
      publishClaimedAt: null,
      publishAttemptedAt: null,
      delay: 0,
      integration: root.integration,
    };
    const child3: any = {
      id: 'post-3',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: claimedAt.toISOString(),
      publishClaimedAt: null,
      publishAttemptedAt: null,
      delay: 0,
      integration: root.integration,
    };
    const children = [child2, child3];
    const updateMany = vi.fn(async (args: any) => {
      const targets = children.filter((child) =>
        args.where.id?.in
          ? args.where.id.in.includes(child.id)
          : args.where.id === child.id
      );
      let count = 0;
      for (const child of targets) {
        if (args.where.state && child.state !== args.where.state) continue;
        if (
          args.where.publishAttemptedAt === null &&
          child.publishAttemptedAt !== null
        ) {
          continue;
        }
        Object.assign(child, args.data);
        count++;
      }
      return { count };
    });
    const findMany = vi.fn(async () => {
      return children
        .filter((child) => child.state === 'PUBLISHING')
        .map((child) => ({
          id: child.id,
          organizationId: child.organizationId,
          publishClaimedAt: child.publishClaimedAt,
          publishAttemptedAt: child.publishAttemptedAt,
          integration: { name: 'X' },
        }));
    });
    const updateManyAndReturn = vi.fn(async (args: any) => {
      const updated: any[] = [];
      for (const child of children) {
        if (!args.where.id.in.includes(child.id)) continue;
        if (args.where.state && child.state !== args.where.state) continue;
        Object.assign(child, args.data);
        updated.push({ id: child.id });
      }
      return updated;
    });
    const repository = Object.create(
      PostsRepository.prototype
    ) as PostsRepository;
    (repository as any)._post = {
      model: { post: { findMany, updateMany, updateManyAndReturn } },
    };

    const claimChild = (id: string) => {
      const child = children.find((candidate) => candidate.id === id);
      if (!child || child.state !== 'QUEUE') return 0;
      child.state = 'PUBLISHING';
      child.publishClaimedAt = claimedAt;
      child.publishAttemptedAt = null;
      return 1;
    };
    const activity = makeActivity({
      getPost: vi.fn(async () => child2),
      getPostsList: vi.fn(async () => [root, child2, child3]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async (id: string) =>
        id === child2.id ? claimChild(id) : 0
      ),
      claimChildForPublish: vi.fn(async (id: string) =>
        id === child3.id ? claimChild(id) : 0
      ),
      markPublishAttempt: vi.fn((id: string, orgId: string) =>
        repository.markPublishAttempt(id, orgId)
      ),
      postComment: vi.fn(async (_rootId: any, _lastId: any, _i: any, [post]: any) => [
        {
          id: post.id,
          postId: `platform-${post.id}`,
          releaseURL: `http://x/${post.id}`,
        },
      ]),
      updatePost: vi.fn(async (id: string, postId: string, releaseURL: string) => {
        const child = children.find((candidate) => candidate.id === id);
        if (child) {
          child.state = 'PUBLISHED';
          child.releaseId = postId;
          child.releaseURL = releaseURL;
        }
      }),
    });
    const handler = getHandler(activity);
    const baseStep = makeStep();
    let updatePostAttempts = 0;
    const dyingStep = {
      ...baseStep,
      run: vi.fn(async (id: string, fn: () => any) => {
        if (id === 'update-post') {
          updatePostAttempts++;
          if (updatePostAttempts === 2) {
            throw new Error('run terminated');
          }
        }
        if (id === 'record-published') {
          throw new Error('run terminated');
        }
        return fn();
      }),
    };

    await expect(
      handler({ step: dyingStep, event: runEvent({ postId: child2.id }) })
    ).rejects.toThrow('run terminated');

    expect(activity.postComment).toHaveBeenCalledTimes(2);
    expect(child2.state).toBe('PUBLISHED');
    expect(child3.state).toBe('PUBLISHING');
    expect(child3.publishClaimedAt).toEqual(claimedAt);
    expect(child3.publishAttemptedAt).toEqual(expect.any(Date));

    const recovery = await repository.recoverStalePublishing();

    expect(recovery.reset).toBe(0);
    expect(recovery.flagged).toEqual([
      { id: child3.id, organizationId: 'org-1', integrationName: 'X' },
    ]);
    expect(child3.state).toBe('ERROR');
    expect(child3.error).toContain('Publish outcome unknown');
    expect(
      updateMany.mock.calls.some(([args]: any[]) => args.data?.state === 'QUEUE')
    ).toBe(false);
  });

  it('KAN-2773 — claims and stamps every follow-up child of a fresh thread before posting', async () => {
    const root = rootPost();
    const child2: any = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: root.publishDate,
      delay: 0,
      integration: root.integration,
    };
    const child3: any = {
      id: 'post-3',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: root.publishDate,
      delay: 0,
      integration: root.integration,
    };
    const order: string[] = [];
    const claimChild = (id: string) => {
      const post = id === child2.id ? child2 : id === child3.id ? child3 : null;
      if (!post || post.state !== 'QUEUE') return 0;
      post.state = 'PUBLISHING';
      order.push(`claim:${id}`);
      return 1;
    };
    const activity = makeActivity({
      getPostsList: vi.fn(async () => [root, child2, child3]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async (id: string) => {
        if (id !== root.id || root.state !== 'QUEUE') return 0;
        root.state = 'PUBLISHING';
        order.push(`claim:${id}`);
        return 1;
      }),
      claimChildForPublish: vi.fn(async (id: string) => claimChild(id)),
      markPublishAttempt: vi.fn(async (id: string) => {
        order.push(`attempt:${id}`);
        return 1;
      }),
      postSocial: vi.fn(async () => {
        order.push(`post:${root.id}`);
        return [{ postId: 'PLATFORMROOT', releaseURL: 'http://x/root' }];
      }),
      postComment: vi.fn(async (_rootId: any, _lastId: any, _i: any, [post]: any) => {
        order.push(`comment:${post.id}`);
        return [
          {
            id: post.id,
            postId: `platform-${post.id}`,
            releaseURL: `http://x/${post.id}`,
          },
        ];
      }),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(order).toEqual([
      `claim:${root.id}`,
      `attempt:${root.id}`,
      `post:${root.id}`,
      `claim:${child2.id}`,
      `attempt:${child2.id}`,
      `comment:${child2.id}`,
      `claim:${child3.id}`,
      `attempt:${child3.id}`,
      `comment:${child3.id}`,
    ]);
  });

  it.each(['DRAFT', 'ERROR'] as const)(
    'KAN-2817 — claims and publishes a %s follow-up after the root publishes',
    async (childState) => {
      const root: any = rootPost({ state: 'QUEUE' });
      const child2: any = {
        id: 'post-2',
        organizationId: 'org-1',
        parentPostId: root.id,
        state: childState,
        integrationId: 'int-1',
        publishDate: root.publishDate,
        delay: 0,
        settings: JSON.stringify({}),
        integration: root.integration,
      };
      const child3: any = {
        ...child2,
        id: 'post-3',
        parentPostId: child2.id,
      };
      const claimed: string[] = [];
      const activity = makeActivity({
        getPostsList: vi.fn(async () => [root, child2, child3]),
        isCommentable: vi.fn(async () => true),
        claimForPublish: vi.fn(async (id: string) => {
          if (id !== root.id || root.state !== 'QUEUE') return 0;
          root.state = 'PUBLISHING';
          claimed.push(id);
          return 1;
        }),
        claimChildForPublish: vi.fn(async (id: string) => {
          const child = id === child2.id ? child2 : id === child3.id ? child3 : null;
          if (
            !child ||
            !['QUEUE', 'DRAFT', 'ERROR'].includes(child.state)
          ) {
            return 0;
          }
          child.state = 'PUBLISHING';
          claimed.push(id);
          return 1;
        }),
        postSocial: vi.fn(async () => [
          { postId: 'PLATFORMROOT', releaseURL: 'http://x/root' },
        ]),
        postComment: vi.fn(async (_rootId: any, _lastId: any, _i: any, [post]: any) => [
          {
            id: post.id,
            postId: `platform-${post.id}`,
            releaseURL: `http://x/${post.id}`,
          },
        ]),
      });
      const handler = getHandler(activity);

      await handler({ step: makeStep(), event: runEvent() });

      expect(claimed).toEqual([root.id, child2.id, child3.id]);
      expect(activity.claimForPublish).toHaveBeenCalledTimes(1);
      expect(activity.claimChildForPublish).toHaveBeenCalledTimes(2);
      expect(activity.claimChildForPublish).toHaveBeenCalledWith(
        child2.id,
        'org-1',
        undefined
      );
      expect(activity.claimChildForPublish).toHaveBeenCalledWith(
        child3.id,
        'org-1',
        undefined
      );
      expect(activity.postComment).toHaveBeenCalledTimes(2);
      expect(activity.updatePost).toHaveBeenCalledWith(
        child2.id,
        `platform-${child2.id}`,
        `http://x/${child2.id}`,
        'org-1',
        undefined,
        undefined
      );
      expect(activity.updatePost).toHaveBeenCalledWith(
        child3.id,
        `platform-${child3.id}`,
        `http://x/${child3.id}`,
        'org-1',
        undefined,
        undefined
      );
      expect(activity.changeState).not.toHaveBeenCalled();
    }
  );

  it('KAN-2817 — a follow-up already PUBLISHING under another run is not double-posted', async () => {
    const root: any = rootPost({ state: 'QUEUE' });
    const child: any = {
      id: 'post-2',
      organizationId: 'org-1',
      parentPostId: root.id,
      state: 'PUBLISHING',
      integrationId: 'int-1',
      publishDate: root.publishDate,
      publishRunId: 'other-run',
      delay: 0,
      settings: JSON.stringify({}),
      integration: root.integration,
    };
    const activity = makeActivity({
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      claimForPublish: vi.fn(async (id: string) => {
        if (id !== root.id || root.state !== 'QUEUE') return 0;
        root.state = 'PUBLISHING';
        return 1;
      }),
      claimChildForPublish: vi.fn(async (id: string) => {
        // Another run owns the PUBLISHING child: the child claim matches zero rows.
        return id === child.id ? 0 : 0;
      }),
      postSocial: vi.fn(async () => [
        { postId: 'PLATFORMROOT', releaseURL: 'http://x/root' },
      ]),
      postComment: vi.fn(async () => [
        { id: child.id, postId: 'SHOULD_NOT_EXIST', releaseURL: 'http://x/c' },
      ]),
    });
    const handler = getHandler(activity);

    await handler({ step: makeStep(), event: runEvent() });

    expect(activity.claimForPublish).toHaveBeenCalledTimes(1);
    expect(activity.claimChildForPublish).toHaveBeenCalledWith(
      child.id,
      'org-1',
      undefined
    );
    expect(activity.postSocial).toHaveBeenCalledTimes(1);
    expect(activity.postComment).not.toHaveBeenCalled();
    expect(activity.updatePost).toHaveBeenCalledTimes(1);
    expect(activity.updatePost).toHaveBeenCalledWith(
      root.id,
      'PLATFORMROOT',
      'http://x/root',
      'org-1',
      undefined,
      undefined
    );
    expect(activity.postThreadFinisher).not.toHaveBeenCalled();
    expect(activity.changeState).not.toHaveBeenCalled();
    expect(child.state).toBe('PUBLISHING');
    expect(child.publishRunId).toBe('other-run');
  });

  it('KAN-2773 — repeat occurrences keep reposting published thread children without a QUEUE claim', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      intervalInDays: 1,
      releaseId: 'PLATFORMROOT',
      releaseURL: 'http://x/root',
    });
    const child: any = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'PUBLISHED',
      integrationId: 'int-1',
      publishDate: root.publishDate,
      releaseId: 'PLATFORMCHILD',
      releaseURL: 'http://x/child',
      delay: 0,
      integration: root.integration,
    };
    const activity = makeActivity({
      getPost: vi.fn(async () => root),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      claimForRepeat: vi.fn(async () => 1),
      postComment: vi.fn(async () => [
        { id: child.id, postId: 'PLATFORMCHILD2', releaseURL: 'http://x/child2' },
      ]),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({ postNow: true, repeat: true }),
    });

    expect(activity.claimForPublish).not.toHaveBeenCalled();
    expect(activity.claimForRepeat).toHaveBeenCalledTimes(1);
    expect(activity.postComment).toHaveBeenCalledTimes(1);
    expect(activity.updatePost).toHaveBeenCalledWith(
      child.id,
      'PLATFORMCHILD2',
      'http://x/child2',
      'org-1',
      undefined,
      undefined
    );
  });

  it.each([
    ['disabled', 'Channel disabled'],
    ['refreshNeeded', 'Refresh channel needed'],
  ])(
    'KAN-2387 — a child retry on a %s channel fails only the child and leaves the root PUBLISHED',
    async (flag, expectedMessage) => {
      const root = rootPost({
        state: 'PUBLISHED',
        releaseId: 'a,b',
        releaseURL: 'http://a,http://b',
        integration: {
          ...rootPost().integration,
          providerIdentifier: 'reddit',
          name: 'Reddit',
          [flag]: true,
        },
      });
      const child = {
        id: 'post-2',
        organizationId: 'org-1',
        state: 'QUEUE',
        integrationId: 'int-1',
        publishDate: new Date(Date.now() - 1000).toISOString(),
        delay: 0,
        settings: JSON.stringify({
          subreddit: ['a', 'b'],
          __postmillPartialCommentRetry: {
            pendingPostId: 'b',
            completedPostId: 'c1',
            completedReleaseURL: 'http://reddit/c1',
            completedCount: 1,
            totalTargets: 2,
          },
        }),
        integration: root.integration,
      };
      const activity = makeActivity({
        getPost: vi.fn(async () => child),
        getPostsList: vi.fn(async () => [root, child]),
        isCommentable: vi.fn(async () => true),
      });
      const handler = getHandler(activity);

      await handler({
        step: makeStep(),
        event: runEvent({ postId: child.id }),
      });

      const errorCalls = activity.changeState.mock.calls.filter(
        (c: any[]) => c[1] === 'ERROR'
      );
      expect(errorCalls).toEqual([
        [child.id, 'ERROR', 'org-1', expectedMessage, [child]],
      ]);
      expect(activity.notifyChannelError).toHaveBeenCalledWith(
        root.organizationId,
        root.integration.name,
        root.integration.providerIdentifier,
        flag === 'disabled' ? 'disabled' : 'refresh',
        child.id
      );
      expect(root.state).toBe('PUBLISHED');
      expect(activity.postComment).not.toHaveBeenCalled();
      expect(activity.sendWebhooks).not.toHaveBeenCalled();
    }
  );

  it('KAN-2387 — accumulates completed targets when a retry partially fails again', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'a,b,c',
      releaseURL: 'http://a,http://b,http://c',
      integration: {
        ...rootPost().integration,
        providerIdentifier: 'reddit',
        name: 'Reddit',
      },
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 0,
      settings: JSON.stringify({
        subreddit: ['a', 'b', 'c'],
        __postmillPartialCommentRetry: {
          pendingPostId: 'b,c',
          completedPostId: 'c1',
          completedReleaseURL: 'http://reddit/c1',
          completedCount: 1,
          totalTargets: 3,
        },
      }),
      integration: root.integration,
    };
    const partialError = new SocialPostPartialError(
      'reddit',
      [
        {
          id: child.id,
          postId: 'c2',
          releaseURL: 'http://reddit/c2',
          status: 'published',
        },
      ],
      2,
      undefined,
      'Reddit published the comment on an earlier subreddit, but a later one failed (1 of 2 subreddits succeeded)'
    );
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postComment: vi.fn(async () => {
        throw partialError;
      }),
      savePartialPost: vi.fn(async () => {}),
    });
    const handler = getHandler(activity);

    await handler({
      step: makeStep(),
      event: runEvent({ postId: child.id }),
    });

    expect(activity.postComment).toHaveBeenCalledWith(
      'b,c',
      undefined,
      root.integration,
      [child],
      expect.any(String)
    );
    const savedSettings = JSON.parse(
      activity.updatePostSettings.mock.calls[0][1]
    );
    expect(savedSettings.__postmillPartialCommentRetry).toEqual({
      pendingPostId: 'c',
      completedPostId: 'c1,c2',
      completedReleaseURL: 'http://reddit/c1,http://reddit/c2',
      completedCount: 2,
      totalTargets: 3,
    });
  });

  it('KAN-2387 — accepts a legacy memoized PostResponse[] post-comment step result', async () => {
    const root = rootPost({
      state: 'PUBLISHED',
      releaseId: 'a',
      releaseURL: 'http://reddit/a',
      integration: {
        ...rootPost().integration,
        providerIdentifier: 'reddit',
        name: 'Reddit',
      },
    });
    const child = {
      id: 'post-2',
      organizationId: 'org-1',
      state: 'QUEUE',
      integrationId: 'int-1',
      publishDate: new Date(Date.now() - 1000).toISOString(),
      delay: 0,
      settings: JSON.stringify({ subreddit: ['a', 'b'] }),
      integration: root.integration,
    };
    const legacyResponses = [
      { id: child.id, postId: 'c1', releaseURL: 'http://reddit/c1' },
    ];
    const activity = makeActivity({
      getPost: vi.fn(async () => child),
      getPostsList: vi.fn(async () => [root, child]),
      isCommentable: vi.fn(async () => true),
      postComment: vi.fn(async () => {
        throw new Error('memoized post-comment step must not re-run');
      }),
    });
    const handler = getHandler(activity);
    const baseStep = makeStep();
    const step = {
      ...baseStep,
      run: vi.fn(async (id: string, fn: () => any) =>
        id === 'post-comment'
          ? JSON.parse(JSON.stringify(legacyResponses))
          : fn()
      ),
    };

    await handler({
      step,
      event: runEvent({ postId: child.id }),
    });

    expect(activity.postComment).not.toHaveBeenCalled();
    expect(activity.updatePost).toHaveBeenCalledWith(
      child.id,
      'c1',
      'http://reddit/c1',
      'org-1',
      undefined,
      undefined
    );
    expect(activity.changeState).not.toHaveBeenCalledWith(
      child.id,
      'ERROR',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
    expect(activity.updatePostSettings).not.toHaveBeenCalled();
  });

  it('4.4f — a legacy repeat without occurrenceDate anchors on publishDate', async () => {
    const publishDate = '2026-07-10T00:00:00.000Z';
    const post = rootPost({ intervalInDays: 2, publishDate });
    const activity = makeActivity({
      getPost: vi.fn(async () => post),
      getPostsList: vi.fn(async () => [post]),
    });
    const handler = getHandler(activity);
    const step = makeStep();

    // In-flight events emitted before occurrenceDate shipped carry no cursor;
    // they must still schedule exactly one distinct next occurrence.
    await handler({
      step,
      event: runEvent({ postNow: true, repeat: true }),
    });

    const [, payload] = step.sendEvent.mock.calls[0] as unknown as [
      unknown,
      any
    ];
    expect(payload.data.occurrenceDate).toBe('2026-07-12T00:00:00.000Z');
    expect(payload.id).toBe(
      `post_post-1_repeat_0_${Date.parse('2026-07-12T00:00:00.000Z')}`
    );
  });
});
