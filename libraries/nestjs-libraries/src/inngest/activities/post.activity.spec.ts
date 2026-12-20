import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';

const sendMock = vi.fn().mockResolvedValue(undefined);
vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: (...args: any[]) => sendMock(...args) },
  isInngestEnabled: () => true,
}));

const safeFetchMock = vi.fn().mockResolvedValue({ status: 200 });
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: any[]) => safeFetchMock(...args),
  webhookSignature: () => 'sha256=test',
  webhookTimeoutMs: () => 10000,
}));

import {
  PostActivity,
  NO_ACTIVE_PLAN_MESSAGE,
} from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';
import { RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors';
import {
  getVpnDispatcher,
  runWithVpnDispatcher,
} from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import { XDto } from '@postmill-ai/provider-kernel/domains/social-dtos';

// Minimal constructor stub — the methods under test only touch a handful of deps.
const build = (over: Partial<Record<string, any>> = {}) => {
  const deps: any = {
    _postService: {},
    _organizationService: {},
    _notificationService: {},
    _integrationManager: {},
    _integrationService: {},
    _refreshIntegrationService: {},
    _webhookService: {},
    _subscriptionService: {},
    _channelEgressService: {
      resolve: vi.fn().mockResolvedValue(undefined),
      run: vi.fn(async (_integration: any, operation: () => any) => operation()),
    },
    _campaignsRepository: {},
    _postsRepository: { isDeleted: vi.fn().mockResolvedValue(false) },
    ...over,
  };
  const activity = new PostActivity(
    deps._postService,
    deps._organizationService,
    deps._notificationService,
    deps._integrationManager,
    deps._integrationService,
    deps._refreshIntegrationService,
    deps._webhookService,
    deps._subscriptionService,
    deps._channelEgressService,
    deps._campaignsRepository,
    deps._postsRepository
  );
  return { activity, deps };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  delete process.env.STRIPE_PUBLISHABLE_KEY;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('PostActivity.claimForPublish (0.7)', () => {
  it('delegates to the repository and returns the count', async () => {
    const claimForPublish = vi.fn().mockResolvedValue(1);
    const { activity } = build({ _postsRepository: { claimForPublish } });

    const result = await activity.claimForPublish('post-1', 'org-1', 'run-1');

    expect(claimForPublish).toHaveBeenCalledWith('post-1', 'org-1', 'run-1');
    expect(result).toBe(1);
  });
});

describe('PostActivity.claimChildForPublish (KAN-2817)', () => {
  it('delegates the child claim to the repository and returns the count', async () => {
    const claimChildForPublish = vi.fn().mockResolvedValue(1);
    const { activity } = build({ _postsRepository: { claimChildForPublish } });

    const result = await activity.claimChildForPublish('child-1', 'org-1', 'run-1');

    expect(claimChildForPublish).toHaveBeenCalledWith(
      'child-1',
      'org-1',
      'run-1'
    );
    expect(result).toBe(1);
  });
});

describe('PostActivity.markPublishAttempt (KAN-948)', () => {
  it('delegates the attempt stamp to the repository', async () => {
    const markPublishAttempt = vi.fn().mockResolvedValue(1);
    const { activity } = build({ _postsRepository: { markPublishAttempt } });

    await expect(
      activity.markPublishAttempt('post-1', 'org-1')
    ).resolves.toBe(1);
    expect(markPublishAttempt).toHaveBeenCalledWith('post-1', 'org-1');
  });
});

describe('PostActivity.isOrganizationPaused', () => {
  it('re-reads the current organization pause state', async () => {
    const getPauseState = vi.fn().mockResolvedValue({ pausedAt: new Date() });
    const { activity } = build({ _organizationService: { getPauseState } });

    await expect(activity.isOrganizationPaused('org-1')).resolves.toBe(true);
    expect(getPauseState).toHaveBeenCalledWith('org-1');
  });
});

describe('PostActivity.searchForMissingThreeHoursPosts recovery id (0.8)', () => {
  it('sends a unique-per-send recovery publish id (never a bare post_<id>)', async () => {
    const post = {
      id: 'p1',
      organizationId: 'org-1',
      integration: { providerIdentifier: 'x', providerVersion: null },
    };
    const { activity } = build({
      _postService: {
        searchForMissingThreeHoursPosts: vi.fn().mockResolvedValue([post, post]),
      },
      _integrationManager: {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue({ maxConcurrentJob: 1 }),
      },
    });

    await activity.searchForMissingThreeHoursPosts();

    const publishIds = sendMock.mock.calls
      .filter((c) => c[0]?.name === 'post/publish')
      .map((c) => c[0].id);
    expect(publishIds).toHaveLength(2);
    for (const id of publishIds) {
      expect(id).toMatch(/^post_p1_recovery_/);
      expect(id).not.toBe('post_p1');
    }
    // unique per send
    expect(new Set(publishIds).size).toBe(2);
    // the post/cancel still precedes each publish
    expect(sendMock.mock.calls.filter((c) => c[0]?.name === 'post/cancel')).toHaveLength(2);
  });
});

describe('PostActivity.recoverStalePublishing (0.7 follow-up, KAN-2371)', () => {
  it('flags aged-out rows, recovers stale PUBLISHING posts, and returns only the flagged identities', async () => {
    const order: string[] = [];
    const flagAgedOutQueueAsError = vi
      .fn()
      .mockImplementation(async () => {
        order.push('flag-queue');
        return 1;
      });
    const flagAgedOutPublishingAsError = vi
      .fn()
      .mockImplementation(async () => {
        order.push('flag-publishing');
        return 1;
      });
    const recoverStalePublishing = vi
      .fn()
      .mockImplementation(async () => {
        order.push('recover');
        return {
          reset: 1,
          flagged: [
            { id: 'post-a', organizationId: 'org-1', integrationName: 'X' },
          ],
        };
      });
    const { activity } = build({
      _postService: {
        flagAgedOutQueueAsError,
        flagAgedOutPublishingAsError,
        recoverStalePublishing,
      },
    });

    const flagged = await activity.recoverStalePublishing();

    expect(flagged).toEqual([
      { id: 'post-a', organizationId: 'org-1', integrationName: 'X' },
    ]);
    expect(flagAgedOutQueueAsError).toHaveBeenCalledTimes(1);
    expect(flagAgedOutPublishingAsError).toHaveBeenCalledTimes(1);
    expect(recoverStalePublishing).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['flag-queue', 'flag-publishing', 'recover']);
    // State recovery alone must not emit side effects; the finder sends them
    // from the memoized flagged list in a separate durable step.
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe('PostActivity.notifyStalePublishing (KAN-948, KAN-2371)', () => {
  it('cancels lingering runs and sends a neutral review notice from the supplied flagged rows', async () => {
    const notifyPostPublishOutcomeUnknown = vi.fn().mockResolvedValue(undefined);
    const notifyPostPublishFailure = vi.fn().mockResolvedValue(undefined);
    const dispatchEvent = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: {
        notifyPostPublishFailure,
        notifyPostPublishOutcomeUnknown,
      },
      _webhookService: { dispatchEvent },
    });

    await activity.notifyStalePublishing([
      { id: 'post-a', organizationId: 'org-1', integrationName: 'X' },
      { id: 'post-b', organizationId: 'org-2', integrationName: 'Bluesky' },
    ]);

    const cancels = sendMock.mock.calls
      .filter((c) => c[0]?.name === 'post/cancel')
      .map((c) => c[0].data.postId);
    expect(cancels).toEqual(['post-a', 'post-b']);
    // Flagged rows must never be re-enqueued for publishing.
    expect(
      sendMock.mock.calls.filter((c) => c[0]?.name === 'post/publish')
    ).toHaveLength(0);
    // The outcome is unknown, so each flagged row gets the neutral review
    // notice, never the definite-failure notice or the post.failed webhook.
    expect(notifyPostPublishFailure).not.toHaveBeenCalled();
    expect(dispatchEvent).not.toHaveBeenCalled();
    expect(notifyPostPublishOutcomeUnknown).toHaveBeenCalledTimes(2);
    expect(notifyPostPublishOutcomeUnknown).toHaveBeenNthCalledWith(
      1,
      'org-1',
      'X',
      'post-a',
      expect.stringContaining('Publish outcome unknown')
    );
    expect(notifyPostPublishOutcomeUnknown).toHaveBeenNthCalledWith(
      2,
      'org-2',
      'Bluesky',
      'post-b',
      expect.stringContaining('Publish outcome unknown')
    );
  });
});

describe('PostActivity.getPost null guard (4.4b)', () => {
  it('returns false when the post is missing instead of throwing', async () => {
    const { activity } = build({
      _postService: { getPostById: vi.fn().mockResolvedValue(null) },
    });

    await expect(activity.getPost('org-1', 'missing')).resolves.toBe(false);
  });
});

describe('PostActivity.hasActivePublishingPlan (KAN-2707)', () => {
  it('allows publishing without a subscription lookup when billing is disabled', async () => {
    const getSubscription = vi.fn();
    const { activity } = build({
      _subscriptionService: { getSubscription },
    });

    await expect(
      activity.hasActivePublishingPlan('org-1')
    ).resolves.toBe(true);
    expect(getSubscription).not.toHaveBeenCalled();
  });

  it('returns false when billing is enabled and the workspace has no subscription row', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test');
    const getSubscription = vi.fn().mockResolvedValue(null);
    const { activity } = build({
      _subscriptionService: { getSubscription },
    });

    await expect(
      activity.hasActivePublishingPlan('org-1')
    ).resolves.toBe(false);
    expect(getSubscription).toHaveBeenCalledWith('org-1');
  });

  it('returns true for a live subscription row', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test');
    const { activity } = build({
      _subscriptionService: {
        getSubscription: vi.fn().mockResolvedValue({
          subscriptionTier: 'PRO',
          deletedAt: null,
          gracePeriodEnd: null,
          cancelAt: null,
        }),
      },
    });

    await expect(
      activity.hasActivePublishingPlan('org-1')
    ).resolves.toBe(true);
  });

  it.each([
    ['a lapsed grace window', { gracePeriodEnd: new Date(Date.now() - 1000) }],
    [
      'a cancelAt past its slack',
      { cancelAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) },
    ],
    ['a soft-deleted row', { deletedAt: new Date() }],
  ])('treats %s as no active plan', async (_label, liveness) => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test');
    const { activity } = build({
      _subscriptionService: {
        getSubscription: vi.fn().mockResolvedValue(liveness),
      },
    });

    await expect(
      activity.hasActivePublishingPlan('org-1')
    ).resolves.toBe(false);
  });

  it('getPost stays post-only so missing-post and missing-plan cases stay distinct', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test');
    const getSubscription = vi.fn();
    const { activity } = build({
      _postService: {
        getPostById: vi.fn().mockResolvedValue({ id: 'p1', deletedAt: null }),
      },
      _subscriptionService: { getSubscription },
    });

    const post = await activity.getPost('org-1', 'p1');

    expect(post).toMatchObject({ id: 'p1' });
    expect(getSubscription).not.toHaveBeenCalled();
  });
});

describe('postSocial publish billing gate (KAN-2707)', () => {
  it('refuses to call the provider when the subscription is not live', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test');
    const post = {
      id: 'p1',
      content: 'Hello',
      campaignId: null,
      image: '[]',
      settings: '{}',
    };
    const getSocialIntegration = vi.fn();
    const { activity } = build({
      _postService: { updateTags: vi.fn(), updateMedia: vi.fn() },
      _subscriptionService: {
        getSubscription: vi.fn().mockResolvedValue({
          gracePeriodEnd: new Date(Date.now() - 1000),
        }),
      },
      _integrationManager: { getSocialIntegration },
    });

    await expect(
      activity.postSocial(
        { id: 'int-1', organizationId: 'org-1', providerIdentifier: 'x' } as any,
        [post as any]
      )
    ).rejects.toThrow(NO_ACTIVE_PLAN_MESSAGE);
    expect(getSocialIntegration).not.toHaveBeenCalled();
  });
});

describe('slimPost via getPostsList (2.5)', () => {
  it('drops token/refreshToken/customInstanceDetails from the integration', async () => {
    const getPostsRecursively = vi.fn().mockResolvedValue([
      {
        id: 'p1',
        parentPostId: null,
        content: 'hi',
        createdAt: new Date('2026-07-01T00:00:00.000Z'),
        updatedAt: new Date('2026-07-02T00:00:00.000Z'),
        integration: {
          id: 'int-1',
          organizationId: 'org-1',
          providerIdentifier: 'x',
          name: 'X',
          token: 'SECRET-TOKEN',
          refreshToken: 'SECRET-REFRESH',
          customInstanceDetails: 'SECRET-INSTANCE',
        },
      },
    ]);
    const { activity } = build({ _postService: { getPostsRecursively } });

    const [post] = await activity.getPostsList('org-1', 'p1');

    expect(post.integration).toBeDefined();
    expect(post.integration.token).toBeUndefined();
    expect(post.integration.refreshToken).toBeUndefined();
    expect(post.integration.customInstanceDetails).toBeUndefined();
    // non-secret fields preserved
    expect(post.integration.id).toBe('int-1');
    expect(post.integration.providerIdentifier).toBe('x');
    // KAN-2774 — retried thread-child detection needs the parent link.
    expect(post.parentPostId).toBeNull();
    // KAN-163 — repeat publishing reads created post time, so this one
    // timestamp survives the slim; the mutable updatedAt still does not.
    expect(post.createdAt).toEqual(new Date('2026-07-01T00:00:00.000Z'));
    expect(post.updatedAt).toBeUndefined();
  });

  it('KAN-2387 — walks a retried child up to the thread root and returns the whole thread', async () => {
    const root = { id: 'p1', parentPostId: null, content: 'root' };
    const child = { id: 'p2', parentPostId: 'p1', content: 'reply' };
    const getPostsRecursively = vi
      .fn()
      .mockImplementation(async (id: string) =>
        id === 'p2' ? [child] : [root, child]
      );
    const { activity } = build({ _postService: { getPostsRecursively } });

    const posts = await activity.getPostsList('org-1', 'p2');

    expect(getPostsRecursively).toHaveBeenCalledWith('p2', true, 'org-1');
    expect(getPostsRecursively).toHaveBeenCalledWith('p1', true, 'org-1');
    expect(posts.map((post: any) => post.id)).toEqual(['p1', 'p2']);
  });
});

describe('postSocial poll mapping + capability guard (2.2)', () => {
  const baseDeps = (post: any) => ({
    _postService: {
      updateTags: vi.fn().mockResolvedValue([post]),
      updateMedia: vi.fn().mockResolvedValue([]),
    },
    _integrationService: {
      getIntegrationById: vi.fn().mockResolvedValue({
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'x',
        internalId: 'ig-1',
        token: 'TOKEN',
      }),
    },
    _orgProviderConfigService: {
      getVpnSelectionForIntegration: vi.fn().mockResolvedValue(null),
    },
  });

  it('forwards poll.options to the adapter for a poll-capable provider (x)', async () => {
    const post = {
      id: 'p1',
      content: 'Vote',
      campaignId: null,
      image: '[]',
      settings: JSON.stringify({ poll: { options: ['a', 'b', 'c'], duration: 24 } }),
    };
    const postSpy = vi.fn().mockResolvedValue([{ postId: 'x1', id: 'p1' }]);
    const { activity } = build({
      ...baseDeps(post),
      _integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({
          editor: 'normal',
          post: postSpy,
        }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
    });

    await activity.postSocial(
      { id: 'int-1', organizationId: 'org-1', providerIdentifier: 'x' } as any,
      [post as any]
    );

    const payload = postSpy.mock.calls[0][2];
    expect(payload[0].poll).toEqual({ options: ['a', 'b', 'c'], duration: 24 });
  });

  it('throws (never publishes plain) when a poll is set on a non-poll provider', async () => {
    const post = {
      id: 'p1',
      content: 'Vote',
      campaignId: null,
      image: '[]',
      settings: JSON.stringify({ poll: { options: ['a', 'b'], duration: 24 } }),
    };
    const postSpy = vi.fn().mockResolvedValue([{ postId: 'm1', id: 'p1' }]);
    const { activity } = build({
      ...baseDeps(post),
      _integrationService: {
        getIntegrationById: vi.fn().mockResolvedValue({
          id: 'int-1',
          organizationId: 'org-1',
          providerIdentifier: 'mastodon',
          internalId: 'ig-1',
          token: 'TOKEN',
        }),
      },
      _integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({ editor: 'normal', post: postSpy }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
    });

    await expect(
      activity.postSocial(
        { id: 'int-1', organizationId: 'org-1', providerIdentifier: 'mastodon' } as any,
        [post as any]
      )
    ).rejects.toThrow(/does not support polls/);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('prefers the occurrence publish time over the row publishDate (KAN-1472)', async () => {
    const rowPublishDate = '2026-12-12T10:00:00.000Z';
    const occurrencePublishDate = '2026-12-13T18:45:00.000Z';
    const post = {
      id: 'p1',
      content: 'Hello',
      campaignId: null,
      image: '[]',
      settings: '{}',
      publishDate: new Date(rowPublishDate),
    };
    const postSpy = vi.fn().mockResolvedValue([{ postId: 'x1', id: 'p1' }]);
    const commentSpy = vi.fn().mockResolvedValue([{ postId: 'x2', id: 'p1' }]);
    const { activity } = build({
      ...baseDeps(post),
      _integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({
          editor: 'normal',
          post: postSpy,
          comment: commentSpy,
        }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
    });
    const integration = {
      id: 'int-1',
      organizationId: 'org-1',
      providerIdentifier: 'x',
    } as any;

    await activity.postSocial(
      integration,
      [post as any],
      occurrencePublishDate
    );
    await activity.postComment(
      'root-release-id',
      undefined,
      integration,
      [post as any],
      occurrencePublishDate
    );
    await activity.postFirstComment(
      'root-release-id',
      integration,
      'first!',
      {},
      occurrencePublishDate
    );
    // Direct callers that supply no occurrence time still get the row's date.
    await activity.postSocial(integration, [post as any]);

    expect(postSpy.mock.calls[0][2][0].publishedAt).toBe(
      occurrencePublishDate
    );
    expect(commentSpy.mock.calls[0][4][0].publishedAt).toBe(
      occurrencePublishDate
    );
    expect(commentSpy.mock.calls[1][4][0].publishedAt).toBe(
      occurrencePublishDate
    );
    expect(postSpy.mock.calls[1][2][0].publishedAt).toBe(rowPublishDate);
  });
});

describe('postSocial streak/start best-effort after publish (KAN-912)', () => {
  it('returns the publish result when streak/start send rejects after a successful post()', async () => {
    const post = {
      id: 'p1',
      content: 'Hello',
      campaignId: null,
      image: '[]',
      settings: '{}',
    };
    const publishResult = [{ postId: 'x1', id: 'p1' }];
    const postSpy = vi.fn().mockResolvedValue(publishResult);
    sendMock.mockRejectedValueOnce(new Error('Inngest event API unavailable'));
    const { activity } = build({
      _postService: {
        updateTags: vi.fn().mockResolvedValue([post]),
        updateMedia: vi.fn().mockResolvedValue([]),
      },
      _integrationManager: {
        getSocialIntegration: vi
          .fn()
          .mockResolvedValue({ editor: 'normal', post: postSpy }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
    });

    await expect(
      activity.postSocial(
        {
          id: 'int-1',
          organizationId: 'org-1',
          providerIdentifier: 'x',
          internalId: 'x-1',
          token: 'TOKEN',
        } as any,
        [post as any]
      )
    ).resolves.toBe(publishResult);

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'streak/start' })
    );
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      expect.stringContaining('streak/start')
    );
  });
});

describe('postSocial streak tracker event ids (KAN-2759)', () => {
  const buildActivity = (over: any = {}) => {
    const postSpy = vi.fn().mockResolvedValue([{ postId: 'x1', id: 'p1' }]);
    const { activity } = build({
      _postService: {
        updateTags: vi.fn(async (_orgId: string, posts: any[]) => posts),
        updateMedia: vi.fn().mockResolvedValue([]),
      },
      _integrationManager: {
        getSocialIntegration: vi
          .fn()
          .mockResolvedValue({ editor: 'normal', post: postSpy }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
      ...over,
    });
    return { activity, postSpy };
  };
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerIdentifier: 'x',
    internalId: 'x-1',
    token: 'TOKEN',
  } as any;
  const post = (id: string) => ({
    id,
    content: 'Hello',
    campaignId: null,
    image: '[]',
    settings: '{}',
  });

  it('emits one streak/start event with a unique id after publish', async () => {
    const { activity } = buildActivity();

    await activity.postSocial(integration, [post('p1') as any]);

    expect(sendMock).toHaveBeenCalledTimes(1);
    const event = sendMock.mock.calls[0][0] as any;
    expect(Array.isArray(event)).toBe(false);
    expect(event.name).toBe('streak/start');
    expect(event.data).toEqual({ organizationId: 'org-1' });
    expect(event.id).toBeTruthy();
    expect(event.id).not.toBe('streak_org-1');
    expect(event.id).toMatch(/^streak_org-1_p1_[0-9a-f-]{36}$/);
  });

  it('never emits a separate streak/cancel event from publish', async () => {
    const { activity } = buildActivity();

    await activity.postSocial(integration, [post('p1') as any]);
    await activity.postSocial(integration, [post('p2') as any]);

    const events = sendMock.mock.calls
      .map(([payload]) => payload)
      .flatMap((payload) => (Array.isArray(payload) ? payload : [payload])) as any[];
    expect(events.map((event) => event.name)).toEqual([
      'streak/start',
      'streak/start',
    ]);
  });

  it('uses distinct start ids for every publish, including consecutive-day repeats of one post', async () => {
    const { activity } = buildActivity();

    await activity.postSocial(
      integration,
      [post('p1') as any],
      '2026-12-01T09:00:00.000Z'
    );
    await activity.postSocial(
      integration,
      [post('p1') as any],
      '2026-12-02T09:00:00.000Z'
    );

    expect(sendMock).toHaveBeenCalledTimes(2);
    const events = sendMock.mock.calls.map(([event]) => event as any);
    expect(events.map((event) => event.name)).toEqual([
      'streak/start',
      'streak/start',
    ]);
    expect(events[0].id).toMatch(/^streak_org-1_p1_[0-9a-f-]{36}$/);
    expect(events[1].id).toMatch(/^streak_org-1_p1_[0-9a-f-]{36}$/);
    expect(events[0].id).not.toBe(events[1].id);
  });

  it('sends only one request and returns the publish result when the send rejects', async () => {
    const { activity } = buildActivity();
    sendMock.mockRejectedValueOnce(new Error('Inngest event API unavailable'));

    await expect(
      activity.postSocial(integration, [post('p1') as any])
    ).resolves.toEqual([{ postId: 'x1', id: 'p1' }]);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({ name: 'streak/start' })
    );
  });
});

describe('PostActivity non-root channel egress', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerIdentifier: 'x',
    providerVersion: 'v1',
    providerConfigId: 'config-1',
    internalId: 'internal-1',
    token: 'token-1',
  } as any;
  const dispatcher = { id: 'vpn-dispatcher' };
  const channelEgressService = () => ({
    run: vi.fn(async (_integration: any, operation: () => any) =>
      runWithVpnDispatcher(dispatcher, operation)
    ),
  });

  it('publishes thread comments inside the channel VPN context', async () => {
    let observedDispatcher: any;
    const comment = vi.fn(async () => {
      observedDispatcher = getVpnDispatcher();
      return [{ postId: 'comment-1', releaseURL: 'https://x/comment-1' }];
    });
    const egress = channelEgressService();
    const { activity } = build({
      _channelEgressService: egress,
      _integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({ editor: 'normal', comment }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
      _postService: {
        updateTags: vi.fn(async (_orgId: string, posts: any[]) => posts),
        updateMedia: vi.fn(async () => []),
      },
    });

    await activity.postComment('root-release', undefined, integration, [
      { id: 'post-1', content: 'comment', settings: '{}', image: '[]' } as any,
    ]);

    expect(egress.run).toHaveBeenCalledWith(integration, expect.any(Function));
    expect(observedDispatcher).toBe(dispatcher);
    expect(getVpnDispatcher()).toBeUndefined();
  });

  it('publishes the first comment inside the channel VPN context', async () => {
    let observedDispatcher: any;
    const comment = vi.fn(async () => {
      observedDispatcher = getVpnDispatcher();
      return [{ postId: 'first-comment', releaseURL: 'https://x/first-comment' }];
    });
    const egress = channelEgressService();
    const { activity } = build({
      _channelEgressService: egress,
      _integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({ editor: 'normal', comment }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
    });

    await activity.postFirstComment('root-release', integration, 'first comment', {});

    expect(egress.run).toHaveBeenCalledWith(integration, expect.any(Function));
    expect(observedDispatcher).toBe(dispatcher);
  });

  it('refreshes a publishing token inside the channel VPN context', async () => {
    const egress = channelEgressService();
    const refresh = vi.fn(async () => ({
      accessToken: 'rotated',
      dispatcher: getVpnDispatcher(),
    }));
    const { activity } = build({
      _channelEgressService: egress,
      _integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({ refreshWait: false }),
      },
      _refreshIntegrationService: { refresh },
    });

    const result = await activity.refreshTokenWithCause(integration, 'expired');

    expect(egress.run).toHaveBeenCalledWith(integration, expect.any(Function));
    expect(result).toEqual({ accessToken: 'rotated', dispatcher });
  });
});

describe('postSocial/postComment delete-after-claim guard', () => {
  it('postSocial returns [] without touching the provider when the post was deleted', async () => {
    const isDeleted = vi.fn().mockResolvedValue(true);
    const getSocialIntegration = vi.fn();
    const { activity } = build({
      _postsRepository: { isDeleted },
      _integrationManager: { getSocialIntegration },
    });

    const result = await activity.postSocial(
      { id: 'int-1', organizationId: 'org-1', providerIdentifier: 'x' } as any,
      [{ id: 'p1', content: 'hi' } as any]
    );

    expect(isDeleted).toHaveBeenCalledWith('p1');
    expect(result).toEqual([]);
    expect(getSocialIntegration).not.toHaveBeenCalled();
  });

  it('postComment returns [] without touching the provider when the post was deleted', async () => {
    const isDeleted = vi.fn().mockResolvedValue(true);
    const getSocialIntegration = vi.fn();
    const { activity } = build({
      _postsRepository: { isDeleted },
      _integrationManager: { getSocialIntegration },
    });

    const result = await activity.postComment(
      'root-release-id',
      undefined,
      { id: 'int-1', organizationId: 'org-1', providerIdentifier: 'x' } as any,
      [{ id: 'p2', content: 'comment' } as any]
    );

    expect(isDeleted).toHaveBeenCalledWith('p2');
    expect(result).toEqual([]);
    expect(getSocialIntegration).not.toHaveBeenCalled();
  });
});

describe('postSocial provider circuit breaker (KAN-830)', () => {
  const integration = (id: string, internalId: string, token: string) =>
    ({
      id,
      organizationId: 'org-1',
      providerIdentifier: 'linkedin',
      internalId,
      token,
    } as any);
  const post = (id: string) =>
    ({
      id,
      content: 'hi',
      campaignId: null,
      image: '[]',
      settings: '{}',
    } as any);

  const buildForPublish = (postSpy: any) =>
    build({
      _postService: {
        updateTags: vi.fn(async (_orgId: string, posts: any[]) => posts),
        updateMedia: vi.fn().mockResolvedValue([]),
      },
      _integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({
          editor: 'normal',
          post: postSpy,
        }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
    });

  it('repeated RefreshTokenError on channel A does not open the breaker for channel B of the same provider and org', async () => {
    const revoked = new RefreshTokenError(
      'linkedin',
      '{}',
      '' as BodyInit,
      'revoked'
    );
    const postSpy = vi.fn(async (internalId: string) => {
      if (internalId === 'channel-a') throw revoked;
      return [{ postId: 'release-b', releaseURL: 'https://example.com/b' }];
    });
    const { activity } = buildForPublish(postSpy);

    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(
        activity.postSocial(integration('int-a', 'channel-a', 'TOKEN-A'), [
          post('p-a'),
        ])
      ).rejects.toThrow('revoked');
    }

    await expect(
      activity.postSocial(integration('int-b', 'channel-b', 'TOKEN-B'), [
        post('p-b'),
      ])
    ).resolves.toEqual([
      { postId: 'release-b', releaseURL: 'https://example.com/b' },
    ]);

    expect(postSpy).toHaveBeenCalledWith(
      'channel-b',
      'TOKEN-B',
      expect.any(Array),
      expect.anything(),
      expect.anything()
    );
  });

  it('still opens the breaker after repeated infrastructure failures', async () => {
    const postSpy = vi.fn(async (internalId: string) => {
      if (internalId === 'channel-a') throw new Error('upstream 503');
      return [{ postId: 'release-b', releaseURL: 'https://example.com/b' }];
    });
    const { activity } = buildForPublish(postSpy);

    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(
        activity.postSocial(integration('int-a', 'channel-a', 'TOKEN-A'), [
          post('p-a'),
        ])
      ).rejects.toThrow('upstream 503');
    }

    await expect(
      activity.postSocial(integration('int-b', 'channel-b', 'TOKEN-B'), [
        post('p-b'),
      ])
    ).rejects.toThrow(/circuit open/);
    expect(postSpy).not.toHaveBeenCalledWith(
      'channel-b',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });
});

describe('PostActivity.sendWebhooks event subscription filter', () => {
  const webhook = (over: Partial<Record<string, any>> = {}) => ({
    id: 'hook-1',
    url: 'https://example.com/hook',
    events: [],
    integrations: [],
    ...over,
  });

  const buildForSend = (
    webhooks: any[],
    releaseURL = 'https://x.com/post/1'
  ) =>
    build({
      _webhookService: { getWebhooks: vi.fn().mockResolvedValue(webhooks) },
      _postService: {
        getPostByForWebhookId: vi.fn().mockResolvedValue({
          id: 'p1',
          content: 'hi',
          releaseURL,
          state: 'PUBLISHED',
          publishDate: new Date('2026-06-09T00:00:00.000Z'),
          integration: { providerIdentifier: 'x', name: 'My X' },
        }),
      },
    });

  it('delivers to legacy (empty events) and post.published-subscribed webhooks, skips the rest', async () => {
    const { activity } = buildForSend([
      webhook({ id: 'legacy', url: 'https://example.com/legacy', events: [] }),
      webhook({ id: 'sub', url: 'https://example.com/sub', events: ['post.published'] }),
      webhook({ id: 'other', url: 'https://example.com/other', events: ['comment.new'] }),
    ]);

    await activity.sendWebhooks('p1', 'org-1', 'int-1');

    const urls = safeFetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toEqual([
      'https://example.com/legacy',
      'https://example.com/sub',
    ]);
    const body = JSON.parse(safeFetchMock.mock.calls[0][1].body);
    expect(body.event).toBe('post.published');
    expect(body.data.postId).toBe('p1');
  });

  it('keeps integration scoping for post.published', async () => {
    const { activity } = buildForSend([
      webhook({
        id: 'match',
        url: 'https://example.com/match',
        events: ['post.published'],
        integrations: [{ id: 'int-1' }],
      }),
      webhook({
        id: 'mismatch',
        url: 'https://example.com/mismatch',
        events: ['post.published'],
        integrations: [{ id: 'int-2' }],
      }),
    ]);

    await activity.sendWebhooks('p1', 'org-1', 'int-1');

    expect(safeFetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://example.com/match',
    ]);
  });

  it('sends a single url plus every destination in urls for a comma-joined releaseURL', async () => {
    const { activity } = buildForSend(
      [webhook({ events: ['post.published'] })],
      'https://www.reddit.com/r/a/comments/1/post/,https://www.reddit.com/r/b/comments/2/post/'
    );

    await activity.sendWebhooks('p1', 'org-1', 'int-1');

    const body = JSON.parse(safeFetchMock.mock.calls[0][1].body);
    expect(body.data.url).toBe('https://www.reddit.com/r/a/comments/1/post/');
    expect(body.data.urls).toEqual([
      'https://www.reddit.com/r/a/comments/1/post/',
      'https://www.reddit.com/r/b/comments/2/post/',
    ]);
  });
});

describe('PostActivity.notifyPostFailed post.failed dispatch', () => {
  it('notifies and dispatches a post.failed webhook event', async () => {
    const notifyPostPublishFailure = vi.fn().mockResolvedValue(undefined);
    const dispatchEvent = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: { notifyPostPublishFailure },
      _webhookService: { dispatchEvent },
    });

    await activity.notifyPostFailed('org-1', 'My X', 'p1', undefined, 'boom');

    expect(notifyPostPublishFailure).toHaveBeenCalledWith(
      'org-1',
      'My X',
      'p1',
      undefined,
      'boom'
    );
    expect(dispatchEvent).toHaveBeenCalledWith('org-1', 'post.failed', {
      postId: 'p1',
      integrationName: 'My X',
      error: 'boom',
    });
  });

  it('redacts access_token before notifying and dispatching the post.failed webhook', async () => {
    const notifyPostPublishFailure = vi.fn().mockResolvedValue(undefined);
    const dispatchEvent = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: { notifyPostPublishFailure },
      _webhookService: { dispatchEvent },
    });
    const raw =
      'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 timed out';

    await activity.notifyPostFailed('org-1', 'Threads', 'p1', undefined, raw);

    expect(notifyPostPublishFailure).toHaveBeenCalledWith(
      'org-1',
      'Threads',
      'p1',
      undefined,
      'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED] timed out'
    );
    expect(dispatchEvent).toHaveBeenCalledWith('org-1', 'post.failed', {
      postId: 'p1',
      integrationName: 'Threads',
      error:
        'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED] timed out',
    });
    expect(JSON.stringify(dispatchEvent.mock.calls[0][2])).not.toContain('SECRET123');
  });

  it('keeps already-redacted failure text idempotent for notifications and webhooks', async () => {
    const notifyPostPublishFailure = vi.fn().mockResolvedValue(undefined);
    const dispatchEvent = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: { notifyPostPublishFailure },
      _webhookService: { dispatchEvent },
    });
    const already =
      'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED] timed out';

    await activity.notifyPostFailed('org-1', 'Threads', 'p1', undefined, already);

    expect(notifyPostPublishFailure).toHaveBeenCalledWith(
      'org-1',
      'Threads',
      'p1',
      undefined,
      already
    );
    expect(dispatchEvent).toHaveBeenCalledWith('org-1', 'post.failed', {
      postId: 'p1',
      integrationName: 'Threads',
      error: already,
    });
    expect(notifyPostPublishFailure.mock.calls[0][4]).not.toContain('[REDACTED]]');
    expect(JSON.stringify(dispatchEvent.mock.calls[0][2])).not.toContain('[REDACTED]]');
  });

  it('preserves ordinary prose in failure messages', async () => {
    const notifyPostPublishFailure = vi.fn().mockResolvedValue(undefined);
    const dispatchEvent = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: { notifyPostPublishFailure },
      _webhookService: { dispatchEvent },
    });
    const message =
      'This is basic information about the release; error code: 500, key: value.';

    await activity.notifyPostFailed('org-1', 'Threads', 'p1', undefined, message);

    expect(notifyPostPublishFailure).toHaveBeenCalledWith(
      'org-1',
      'Threads',
      'p1',
      undefined,
      message
    );
    expect(dispatchEvent).toHaveBeenCalledWith('org-1', 'post.failed', {
      postId: 'p1',
      integrationName: 'Threads',
      error: message,
    });
  });

  it('still resolves when the webhook dispatch throws', async () => {
    const { activity } = build({
      _notificationService: {
        notifyPostPublishFailure: vi.fn().mockResolvedValue(undefined),
      },
      _webhookService: {
        dispatchEvent: vi.fn().mockRejectedValue(new Error('db down')),
      },
    });

    await expect(
      activity.notifyPostFailed('org-1', 'My X', 'p1', 'comment', 'boom')
    ).resolves.toBeUndefined();
  });

  it('redacts credential-bearing URLs before notification and post.failed webhook', async () => {
    const notifyPostPublishFailure = vi.fn().mockResolvedValue(undefined);
    const dispatchEvent = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: { notifyPostPublishFailure },
      _webhookService: { dispatchEvent },
    });
    const raw =
      'Outbound request to https://graph.facebook.com/v20.0/video-1?fields=status&access_token=live-secret timed out after 30000ms';

    await activity.notifyPostFailed('org-1', 'Facebook', 'p1', undefined, raw);

    const notifiedMessage = notifyPostPublishFailure.mock.calls[0][4];
    expect(notifiedMessage).not.toContain('live-secret');
    expect(notifiedMessage).toContain('access_token=[REDACTED]');
    expect(dispatchEvent.mock.calls[0][2].error).toBe(notifiedMessage);
  });
});

describe('PostActivity.notifyPostPublishOutcomeUnknown', () => {
  it('sends the neutral notice and never dispatches post.failed', async () => {
    const notifyPostPublishOutcomeUnknown = vi.fn().mockResolvedValue(undefined);
    const notifyPostPublishFailure = vi.fn().mockResolvedValue(undefined);
    const dispatchEvent = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: {
        notifyPostPublishOutcomeUnknown,
        notifyPostPublishFailure,
      },
      _webhookService: { dispatchEvent },
    });

    await activity.notifyPostPublishOutcomeUnknown(
      'org-1',
      'My X',
      'p1',
      'Publish outcome unknown: verify the channel.'
    );

    expect(notifyPostPublishOutcomeUnknown).toHaveBeenCalledWith(
      'org-1',
      'My X',
      'p1',
      'Publish outcome unknown: verify the channel.'
    );
    expect(notifyPostPublishFailure).not.toHaveBeenCalled();
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it('redacts credential-bearing URLs before the outcome-unknown notice', async () => {
    const notifyPostPublishOutcomeUnknown = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: { notifyPostPublishOutcomeUnknown },
    });

    await activity.notifyPostPublishOutcomeUnknown(
      'org-1',
      'Facebook',
      'p1',
      'Outbound request to https://graph.facebook.com/v20.0/me?access_token=live-secret timed out'
    );

    const notifiedMessage = notifyPostPublishOutcomeUnknown.mock.calls[0][3];
    expect(notifiedMessage).not.toContain('live-secret');
    expect(notifiedMessage).toContain('access_token=[REDACTED]');
  });

  it('forwards resolved release URLs to the outcome-unknown notice', async () => {
    const notifyPostPublishOutcomeUnknown = vi.fn().mockResolvedValue(undefined);
    const { activity } = build({
      _notificationService: { notifyPostPublishOutcomeUnknown },
    });
    const releaseURL =
      'https://www.reddit.com/r/one/comments/abc123/a_title/';

    await activity.notifyPostPublishOutcomeUnknown(
      'org-1',
      'Reddit',
      'p1',
      `Publish outcome unknown: verify the channel. Already published: r/one (${releaseURL}).`,
      releaseURL
    );

    expect(notifyPostPublishOutcomeUnknown).toHaveBeenCalledWith(
      'org-1',
      'Reddit',
      'p1',
      expect.stringContaining(releaseURL),
      releaseURL
    );
  });
});

describe('PostActivity.importPublishedPosts', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerIdentifier: 'x',
    providerVersion: 'v1',
    internalId: 'account-1',
    providerConfigId: 'config-1',
    type: 'social',
    token: 'token',
    tokenExpiration: null,
  };
  const imported = [{
    id: 'release-1',
    url: 'https://example.com/release-1',
    text: 'imported',
    publishedAt: '2026-02-15T12:00:00.000Z',
    media: [],
  }];

  it('no-ops for providers without the capability', async () => {
    const importPublishedPosts = vi.fn();
    const { activity } = build({
      _integrationService: { getIntegrationById: vi.fn().mockResolvedValue(integration) },
      _integrationManager: { getSocialIntegrationUnchecked: vi.fn().mockReturnValue({}) },
      _postsRepository: { importPublishedPosts },
    });

    await expect(activity.importPublishedPosts({
      integrationId: 'int-1',
      organizationId: 'org-1',
    })).resolves.toEqual({ fetched: 0, inserted: 0, skipped: 0 });
    expect(importPublishedPosts).not.toHaveBeenCalled();
  });

  it('imports through the repository without composer or publish side effects', async () => {
    const listPublishedPosts = vi.fn().mockResolvedValue(imported);
    const importPublishedPosts = vi.fn().mockResolvedValue({ inserted: 1, skipped: 0 });
    const clientInformation = { client_id: 'client', client_secret: 'secret', instanceUrl: '' };
    const postService = { startWorkflow: vi.fn() };
    const notificationService = { notifyPostPublished: vi.fn() };
    const webhookService = { dispatchEvent: vi.fn() };
    const { activity } = build({
      _postService: postService,
      _notificationService: notificationService,
      _webhookService: webhookService,
      _integrationService: { getIntegrationById: vi.fn().mockResolvedValue(integration) },
      _integrationManager: {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue({ listPublishedPosts }),
        requireClientInformation: vi.fn().mockResolvedValue(clientInformation),
        mergeExternalInstanceDetails: vi.fn().mockReturnValue(clientInformation),
      },
      _postsRepository: { importPublishedPosts },
    });

    await expect(activity.importPublishedPosts({
      integrationId: 'int-1',
      organizationId: 'org-1',
    })).resolves.toEqual({ fetched: 1, inserted: 1, skipped: 0 });
    expect(listPublishedPosts).toHaveBeenCalledWith(
      'account-1',
      'token',
      expect.any(Date),
      50,
      integration,
      clientInformation
    );
    const since = listPublishedPosts.mock.calls[0][2] as Date;
    expect(Date.now() - since.getTime()).toBeGreaterThanOrEqual(29 * 24 * 60 * 60 * 1000);
    expect(Date.now() - since.getTime()).toBeLessThan(31 * 24 * 60 * 60 * 1000);
    expect(importPublishedPosts).toHaveBeenCalledWith('org-1', 'int-1', 'x', imported);
    expect(postService.startWorkflow).not.toHaveBeenCalled();
    expect(notificationService.notifyPostPublished).not.toHaveBeenCalled();
    expect(webhookService.dispatchEvent).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('uses the channel VPN dispatcher for token refresh and post listing', async () => {
    const dispatcher = { name: 'channel-vpn' };
    const observedDispatchers: unknown[] = [];
    const expiredIntegration = {
      ...integration,
      tokenExpiration: new Date(Date.now() - 1000),
    };
    const refresh = vi.fn().mockImplementation(async () => {
      observedDispatchers.push(getVpnDispatcher());
      return { accessToken: 'refreshed-token' };
    });
    const listPublishedPosts = vi.fn().mockImplementation(async () => {
      observedDispatchers.push(getVpnDispatcher());
      return imported;
    });
    const resolve = vi.fn().mockResolvedValue(dispatcher);
    const { activity } = build({
      _integrationService: {
        getIntegrationById: vi.fn().mockResolvedValue(expiredIntegration),
      },
      _integrationManager: {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue({ listPublishedPosts }),
        requireClientInformation: vi.fn().mockResolvedValue(undefined),
        mergeExternalInstanceDetails: vi.fn().mockReturnValue(undefined),
      },
      _refreshIntegrationService: { refresh },
      _channelEgressService: { resolve },
      _postsRepository: {
        importPublishedPosts: vi.fn().mockResolvedValue({ inserted: 1, skipped: 0 }),
      },
    });

    await expect(activity.importPublishedPosts({
      integrationId: 'int-1',
      organizationId: 'org-1',
    })).resolves.toEqual({ fetched: 1, inserted: 1, skipped: 0 });

    expect(resolve).toHaveBeenCalledWith(expiredIntegration);
    expect(observedDispatchers).toEqual([dispatcher, dispatcher]);
    expect(listPublishedPosts.mock.calls[0][1]).toBe('refreshed-token');
  });

  it('contains provider failures and does not write partial input', async () => {
    const importPublishedPosts = vi.fn();
    const { activity } = build({
      _integrationService: { getIntegrationById: vi.fn().mockResolvedValue(integration) },
      _integrationManager: {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
          listPublishedPosts: vi.fn().mockRejectedValue(new Error('provider unavailable')),
        }),
        requireClientInformation: vi.fn().mockResolvedValue(undefined),
        mergeExternalInstanceDetails: vi.fn().mockReturnValue(undefined),
      },
      _postsRepository: { importPublishedPosts },
    });
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

    await expect(activity.importPublishedPosts({
      integrationId: 'int-1',
      organizationId: 'org-1',
    })).resolves.toEqual({ fetched: 0, inserted: 0, skipped: 0 });
    expect(importPublishedPosts).not.toHaveBeenCalled();
  });
});

describe('PostActivity.postThreadFinisher', () => {
  const makePost = (settings: Record<string, unknown>) => ({
    id: 'post-1',
    content: 'Root post',
    image: JSON.stringify([{ id: 'root-image', path: '/root.png' }]),
    settings: JSON.stringify(settings),
  });
  const integration = { providerIdentifier: 'x' } as any;

  it.each(['x', 'threads', 'bluesky'])('publishes a media-free closing reply for %s', async (providerIdentifier) => {
    const { activity } = build();
    const postComment = vi.spyOn(activity, 'postComment').mockResolvedValue([]);
    const post = makePost({
      active_thread_finisher: true,
      thread_finisher: 'Closing post',
    });

    await activity.postThreadFinisher(
      'root-release',
      'last-reply-release',
      { ...integration, providerIdentifier },
      post as any
    );

    expect(postComment).toHaveBeenCalledWith(
      'root-release',
      'last-reply-release',
      { ...integration, providerIdentifier },
      [
        expect.objectContaining({
          id: 'post-1',
          content: 'Closing post',
          image: '[]',
        }),
      ]
    );
  });

  it.each([
    { settings: { active_thread_finisher: false, thread_finisher: 'Closing post' } },
    { settings: { active_thread_finisher: true, thread_finisher: '  ' } },
    { settings: { active_thread_finisher: true, thread_finisher: 'Closing post' }, providerIdentifier: 'telegram' },
  ])('skips disabled, blank, or unsupported finishers', async ({ settings, providerIdentifier }) => {
    const { activity } = build();
    const postComment = vi.spyOn(activity, 'postComment').mockResolvedValue([]);

    await expect(activity.postThreadFinisher(
      'root-release',
      undefined,
      { ...integration, providerIdentifier: providerIdentifier || 'x' },
      makePost(settings) as any
    )).resolves.toEqual([]);
    expect(postComment).not.toHaveBeenCalled();
  });
});

describe('PostActivity provider acceptance guard', () => {
  const post = {
    id: 'p1',
    content: 'hello',
    campaignId: null,
    image: '[]',
    settings: '{}',
  };
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerIdentifier: 'kick',
    internalId: '123',
    token: 'TOKEN',
  } as any;

  const buildWithProvider = (method: 'post' | 'comment', response: any) =>
    build({
      _postService: {
        updateTags: vi.fn().mockResolvedValue([post]),
        updateMedia: vi.fn().mockResolvedValue([]),
      },
      _integrationManager: {
        getSocialIntegration: vi.fn().mockResolvedValue({
          editor: 'normal',
          [method]: vi.fn().mockResolvedValue(response),
        }),
        requireClientInformation: vi.fn().mockResolvedValue({}),
      },
    });

  it('postSocial rejects a provider status error before it can be persisted', async () => {
    const { activity } = buildWithProvider('post', [
      {
        id: 'p1',
        postId: '',
        releaseURL: 'https://kick.com/channel',
        status: 'error',
        error: 'Kick rejected the chat message',
      },
    ]);

    await expect(
      activity.postSocial(integration, [post as any])
    ).rejects.toThrow('Kick rejected the chat message');
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('postSocial rejects a provider status failed response without emitting streak/start', async () => {
    const { activity } = buildWithProvider('post', [
      {
        id: 'p1',
        postId: '',
        releaseURL: 'https://kick.com/channel',
        status: 'failed',
      },
    ]);

    await expect(
      activity.postSocial(integration, [post as any])
    ).rejects.toThrow('Provider kick did not publish the post (status: failed)');
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('postComment rejects a provider status failed response', async () => {
    const { activity } = buildWithProvider('comment', [
      {
        id: 'p1',
        postId: '',
        releaseURL: 'https://kick.com/channel',
        status: 'failed',
      },
    ]);

    await expect(
      activity.postComment('root-id', undefined, integration, [post as any])
    ).rejects.toThrow('Provider kick did not publish the post (status: failed)');
  });

  it('postFirstComment rejects a provider status error response', async () => {
    const { activity } = buildWithProvider('comment', [
      {
        id: 'p1',
        postId: '',
        releaseURL: 'https://kick.com/channel',
        status: 'error',
      },
    ]);

    await expect(
      activity.postFirstComment('root-id', integration, 'first comment')
    ).rejects.toThrow('Provider kick did not publish the post (status: error)');
  });
});

describe('PostActivity._maybeAppendUtm query placement (KAN-1089)', () => {
  it('adds UTM before the fragment and preserves it', async () => {
    const findById = vi
      .fn()
      .mockResolvedValue({ utmEnabled: true, name: 'My Campaign' });
    const { activity } = build({ _campaignsRepository: { findById } });

    const result = await (activity as any)._maybeAppendUtm(
      'Install: https://example.com/guide#install',
      'camp-1',
      'org-1',
      'x'
    );

    expect(result).toBe(
      'Install: https://example.com/guide?utm_campaign=my-campaign&utm_source=x&utm_medium=social#install'
    );
  });

  it('tags URLs whose path or unrelated query merely contains utm_campaign', async () => {
    const findById = vi
      .fn()
      .mockResolvedValue({ utmEnabled: true, name: 'My Campaign' });
    const { activity } = build({ _campaignsRepository: { findById } });

    const result = await (activity as any)._maybeAppendUtm(
      'See https://example.com/blog/utm_campaign-guide and https://example.com/page?notutm_campaign=1',
      'camp-1',
      'org-1',
      'x'
    );

    expect(result).toContain(
      'https://example.com/blog/utm_campaign-guide?utm_campaign=my-campaign&utm_source=x&utm_medium=social'
    );
    expect(result).toContain(
      'https://example.com/page?notutm_campaign=1&utm_campaign=my-campaign&utm_source=x&utm_medium=social'
    );
  });

  it('does not add a second utm_campaign when the query already has one', async () => {
    const findById = vi
      .fn()
      .mockResolvedValue({ utmEnabled: true, name: 'My Campaign' });
    const { activity } = build({ _campaignsRepository: { findById } });
    const url = 'https://example.com/guide?utm_campaign=existing#install';

    const result = await (activity as any)._maybeAppendUtm(
      `Read ${url}`,
      'camp-1',
      'org-1',
      'x'
    );

    expect(result).toBe(`Read ${url}`);
  });
});

describe('PostActivity._maybeAppendUtm trailing punctuation (KAN-1091)', () => {
  it('keeps sentence punctuation outside the tagged destination URL', async () => {
    const findById = vi
      .fn()
      .mockResolvedValue({ utmEnabled: true, name: 'My Campaign' });
    const { activity } = build({ _campaignsRepository: { findById } });
    const utm = 'utm_campaign=my-campaign&utm_source=x&utm_medium=social';

    const result = await (activity as any)._maybeAppendUtm(
      'Read https://example.com/promo. Also https://example.com/promo, and (https://example.com/promo).',
      'camp-1',
      'org-1',
      'x'
    );

    expect(result).toBe(
      `Read https://example.com/promo?${utm}. Also https://example.com/promo?${utm}, and (https://example.com/promo?${utm}).`
    );
  });

  it('keeps punctuation outside an existing query string', async () => {
    const findById = vi
      .fn()
      .mockResolvedValue({ utmEnabled: true, name: 'My Campaign' });
    const { activity } = build({ _campaignsRepository: { findById } });

    const result = await (activity as any)._maybeAppendUtm(
      'See https://example.com/promo?ref=news.',
      'camp-1',
      'org-1',
      'x'
    );

    expect(result).toBe(
      'See https://example.com/promo?ref=news&utm_campaign=my-campaign&utm_source=x&utm_medium=social.'
    );
  });

  it('keeps ! and ? outside URLs and balanced parentheses inside', async () => {
    const findById = vi
      .fn()
      .mockResolvedValue({ utmEnabled: true, name: 'My Campaign' });
    const { activity } = build({ _campaignsRepository: { findById } });
    const utm = 'utm_campaign=my-campaign&utm_source=x&utm_medium=social';

    const result = await (activity as any)._maybeAppendUtm(
      'Wow https://example.com/promo! Seen https://example.com/promo? See https://en.wikipedia.org/wiki/Mercury_(planet)',
      'camp-1',
      'org-1',
      'x'
    );

    expect(result).toBe(
      `Wow https://example.com/promo?${utm}! Seen https://example.com/promo?${utm}? See https://en.wikipedia.org/wiki/Mercury_(planet)?${utm}`
    );
  });
});

describe('XDto poll validation (2.2)', () => {
  const makeX = (poll: any) =>
    plainToInstance(XDto, { who_can_reply_post: 'everyone', poll });

  it('rejects a 1-option poll', async () => {
    const errors = await validate(makeX({ options: ['only-one'], duration: 24 }));
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a disallowed duration', async () => {
    const errors = await validate(makeX({ options: ['a', 'b'], duration: 999 }));
    expect(errors.length).toBeGreaterThan(0);
  });

  it('accepts a valid 2-4 option poll with an allowed duration', async () => {
    const errors = await validate(makeX({ options: ['a', 'b', 'c'], duration: 168 }));
    expect(errors).toHaveLength(0);
  });
});
