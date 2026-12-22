import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionContext, HttpStatus } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

vi.mock('@sentry/nestjs', () => ({ metrics: { count: vi.fn() } }));
vi.mock('file-type', () => ({ fromBuffer: vi.fn() }));
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: vi.fn().mockResolvedValue({ status: 200 }),
  webhookSignature: vi.fn(() => 'signature'),
  webhookTimeoutMs: vi.fn(() => 1000),
}));

import { WebhookController } from './webhooks.controller';
import { AutopostController } from './autopost.controller';
import { PostsController } from './posts.controller';
import { PublicIntegrationsController } from '@postmill-ai/backend/public-api/routes/v1/public.integrations.controller';
import { PoliciesGuard } from '@postmill-ai/backend/services/auth/permissions/permissions.guard';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';

const org = {
  id: 'org-1',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  users: [{ roleKey: 'owner' }],
} as any;

const reflector = {
  get: (key: string, target: any) => Reflect.getMetadata(key, target),
} as unknown as Reflector;

function subscriptionFixture(tier: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY') {
  return {
    subscriptionTier: tier,
    totalChannels: pricing[tier].channel,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    extraStorageGb: 0,
    extraVideoExports: 0,
    extraChannels: 0,
    extraTeamMembers: 0,
    extraPosts: 0,
    extraBrandKits: 0,
    extraWebhooks: 0,
    extraCompetitors: 0,
    limitOverrides: null as null,
  };
}

function buildPermissions(options: {
  tier?: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY';
  webhooksUsed?: number;
  postsUsed?: number;
} = {}) {
  const tier = options.tier ?? 'STARTER';
  const subscriptionService = {
    getSubscriptionByOrganizationId: vi
      .fn()
      .mockResolvedValue(subscriptionFixture(tier)),
    getCreditsFrom: vi.fn().mockResolvedValue(0),
  };
  const postsService = {
    countPostsFromDay: vi.fn().mockResolvedValue(options.postsUsed ?? 0),
  };
  const integrationService = {
    getIntegrationsList: vi.fn().mockResolvedValue([]),
    getIntegrationById: vi.fn().mockResolvedValue(null),
  };
  const webhooksService = {
    getTotal: vi.fn().mockResolvedValue(options.webhooksUsed ?? 0),
  };
  const organizationService = {
    getTeam: vi.fn().mockResolvedValue({ users: [] }),
  };
  const brandsRepository = { countBrands: vi.fn().mockResolvedValue(0) };
  const watchlistRepository = { countByOrg: vi.fn().mockResolvedValue(0) };
  const storageService = {
    getMountedConfigs: vi.fn().mockResolvedValue([]),
  };
  const aiSettingsRepository = {
    countInFlightVideoExports: vi.fn().mockResolvedValue(0),
    getMediaJobByIdempotencyKey: vi.fn().mockResolvedValue(null),
  };

  const service = new PermissionsService(
    subscriptionService as any,
    postsService as any,
    integrationService as any,
    webhooksService as any,
    organizationService as any,
    brandsRepository as any,
    watchlistRepository as any,
    storageService as any,
    aiSettingsRepository as any
  );

  return { service, postsService, webhooksService };
}

function contextFor(handler: (...args: any[]) => unknown, request: any) {
  return {
    getHandler: () => handler,
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

async function paymentRequired(
  guard: PoliciesGuard,
  handler: (...args: any[]) => unknown,
  request: any,
  section: Sections,
  action: AuthorizationActions
) {
  const err = await guard
    .canActivate(contextFor(handler, request))
    .catch((e) => e);

  expect(err).toBeInstanceOf(SubscriptionException);
  expect(err.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
  expect(err.getResponse()).toMatchObject({ section, action });
}

describe('billing plan caps keep management routes usable — KAN-2812', () => {
  beforeEach(() => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
  });

  afterEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    vi.clearAllMocks();
  });

  it('allows test-ping at the webhook allowance while creating a webhook still returns 402', async () => {
    const { service, webhooksService } = buildPermissions({
      tier: 'STARTER',
      webhooksUsed: pricing.STARTER.webhooks,
    });
    const guard = new PoliciesGuard(reflector, service);
    const controller = new WebhookController(webhooksService as any);
    const webhook = {
      id: 'hook-1',
      url: 'https://example.test/hook',
      name: 'Ops',
      events: ['post.published'],
      integrations: [] as Array<{ id: string }>,
    };
    (webhooksService as any).getWebhooks = vi
      .fn()
      .mockResolvedValue([webhook]);

    expect(
      Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        WebhookController.prototype.testPing
      )
    ).toBeUndefined();
    await expect(
      guard.canActivate(
        contextFor(WebhookController.prototype.testPing, {
          path: '/webhooks/test-ping/hook-1',
          org,
        })
      )
    ).resolves.toBe(true);

    await expect(controller.testPing(org, 'hook-1')).resolves.toEqual({
      success: true,
      status: 200,
    });
    expect(safeFetch).toHaveBeenCalledWith(
      webhook.url,
      expect.objectContaining({ method: 'POST' })
    );

    await paymentRequired(
      guard,
      WebhookController.prototype.createAWebhook,
      { path: '/webhooks', org },
      Sections.WEBHOOKS,
      AuthorizationActions.Create
    );
  });

  it('allows editing and creating Autopost rules at the webhook allowance', async () => {
    const { service } = buildPermissions({
      tier: 'STARTER',
      webhooksUsed: pricing.STARTER.webhooks,
    });
    const guard = new PoliciesGuard(reflector, service);
    const autopostService = {
      createAutopost: vi.fn().mockResolvedValue({ id: 'rule-1' }),
    };
    const controller = new AutopostController(autopostService as any);
    const body = {
      title: 'Rule',
      content: '',
      lastUrl: '',
      onSlot: true,
      syncLast: false,
      url: 'https://example.test/feed',
      active: true,
      addPicture: false,
      generateContent: false,
      integrations: [] as Array<{ id: string }>,
    };

    for (const method of ['createAutopost', 'updateAutopost'] as const) {
      expect(
        Reflect.getMetadata(
          CHECK_POLICIES_KEY,
          AutopostController.prototype[method]
        )
      ).toBeUndefined();
      await expect(
        guard.canActivate(
          contextFor(AutopostController.prototype[method], {
            path: `/autopost/${method === 'updateAutopost' ? 'rule-1' : ''}`,
            org,
          })
        )
      ).resolves.toBe(true);
    }

    await expect(controller.updateAutopost(org, body, 'rule-1')).resolves.toEqual({
      id: 'rule-1',
    });
    expect(autopostService.createAutopost).toHaveBeenCalledWith(
      'org-1',
      body,
      'rule-1'
    );
  });

  it('keeps single and group date changes, and moves to draft, available at the monthly post cap', async () => {
    const { service, postsService } = buildPermissions({
      tier: 'STARTER',
      postsUsed: pricing.STARTER.posts_per_month,
    });
    const guard = new PoliciesGuard(reflector, service);
    const controllerPostsService = {
      getPostById: vi.fn().mockResolvedValue({ id: 'post-1', state: 'QUEUE' }),
      getPostRootsByGroup: vi
        .fn()
        .mockResolvedValue([{ id: 'post-1', state: 'QUEUE' }]),
      changeDate: vi.fn().mockResolvedValue({ id: 'post-1', state: 'QUEUE' }),
      changeGroupDate: vi.fn().mockResolvedValue({ count: 2 }),
      changePostStatus: vi.fn().mockResolvedValue({ id: 'post-1', state: 'DRAFT' }),
    };
    const controller = new PostsController(
      controllerPostsService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      service as any,
      {} as any,
      {} as any
    );

    for (const method of ['changeDate', 'changeGroupDate', 'changePostStatus'] as const) {
      expect(
        Reflect.getMetadata(
          CHECK_POLICIES_KEY,
          PostsController.prototype[method]
        )
      ).toEqual([[AuthorizationActions.Update, Sections.POSTS_PER_MONTH]]);
    }

    await expect(
      guard.canActivate(
        contextFor(PostsController.prototype.changeDate, {
          path: '/posts/post-1/date',
          org,
        })
      )
    ).resolves.toBe(true);
    await expect(
      controller.changeDate(org, 'post-1', {
        date: '2030-01-01T10:00:00.000Z',
      })
    ).resolves.toEqual({ id: 'post-1', state: 'QUEUE' });
    expect(controllerPostsService.changeDate).toHaveBeenCalledWith(
      'org-1',
      'post-1',
      '2030-01-01T10:00:00.000Z',
      'schedule'
    );

    await expect(
      guard.canActivate(
        contextFor(PostsController.prototype.changeGroupDate, {
          path: '/posts/group/group-1/date',
          org,
        })
      )
    ).resolves.toBe(true);
    await controller.changeGroupDate(org, 'group-1', {
      date: '2030-01-01T10:00:00.000Z',
    });
    expect(controllerPostsService.changeGroupDate).toHaveBeenCalledWith(
      'org-1',
      'group-1',
      '2030-01-01T10:00:00.000Z',
      'schedule'
    );

    await expect(
      guard.canActivate(
        contextFor(PostsController.prototype.changePostStatus, {
          path: '/posts/post-1/status',
          org,
        })
      )
    ).resolves.toBe(true);
    await expect(
      controller.changePostStatus(org, 'post-1', { status: 'draft' })
    ).resolves.toEqual({ id: 'post-1', state: 'DRAFT' });
    expect(controllerPostsService.changePostStatus).toHaveBeenCalledWith(
      'org-1',
      'post-1',
      'draft'
    );

    // Draft updates and explicit date-only edits never consume monthly capacity.
    controllerPostsService.getPostById.mockResolvedValue({
      id: 'post-1',
      state: 'DRAFT',
    });
    await expect(
      controller.changeDate(org, 'post-1', {
        date: '2030-01-02T10:00:00.000Z',
      })
    ).resolves.toEqual({ id: 'post-1', state: 'QUEUE' });
    controllerPostsService.getPostById.mockResolvedValue({
      id: 'post-1',
      state: 'ERROR',
    });
    await expect(
      controller.changeDate(org, 'post-1', {
        date: '2030-01-03T10:00:00.000Z',
        action: 'update',
      })
    ).resolves.toEqual({ id: 'post-1', state: 'QUEUE' });

    const ability = await service.check(org.id, org.createdAt, 'USER', [
      [AuthorizationActions.Create, Sections.POSTS_PER_MONTH],
    ]);
    expect(
      ability.can(AuthorizationActions.Create, Sections.POSTS_PER_MONTH)
    ).toBe(false);
    expect(postsService.countPostsFromDay).toHaveBeenCalled();
  });

  it('rejects re-queuing a failed post at the monthly cap on single and group date routes', async () => {
    const { service } = buildPermissions({
      tier: 'STARTER',
      postsUsed: pricing.STARTER.posts_per_month,
    });
    const guard = new PoliciesGuard(reflector, service);
    const controllerPostsService = {
      getPostById: vi
        .fn()
        .mockResolvedValue({ id: 'post-1', state: 'ERROR' }),
      getPostRootsByGroup: vi.fn().mockResolvedValue([
        { id: 'post-1', state: 'QUEUE' },
        { id: 'post-2', state: 'ERROR' },
      ]),
      changeDate: vi.fn(),
      changeGroupDate: vi.fn(),
    };
    const controller = new PostsController(
      controllerPostsService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      service as any,
      {} as any,
      {} as any
    );

    await expect(
      guard.canActivate(
        contextFor(PostsController.prototype.changeDate, {
          path: '/posts/post-1/date',
          org,
        })
      )
    ).resolves.toBe(true);
    const singleErr = await controller
      .changeDate(org, 'post-1', {
        date: '2030-01-02T10:00:00.000Z',
      })
      .catch((e) => e);
    expect(singleErr).toBeInstanceOf(SubscriptionException);
    expect(singleErr.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
    expect(singleErr.getResponse()).toMatchObject({
      section: Sections.POSTS_PER_MONTH,
      action: AuthorizationActions.Create,
    });
    expect(controllerPostsService.changeDate).not.toHaveBeenCalled();

    await expect(
      guard.canActivate(
        contextFor(PostsController.prototype.changeGroupDate, {
          path: '/posts/group/group-1/date',
          org,
        })
      )
    ).resolves.toBe(true);
    const groupErr = await controller
      .changeGroupDate(org, 'group-1', {
        date: '2030-01-02T10:00:00.000Z',
      })
      .catch((e) => e);
    expect(groupErr).toBeInstanceOf(SubscriptionException);
    expect(groupErr.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
    expect(groupErr.getResponse()).toMatchObject({
      section: Sections.POSTS_PER_MONTH,
      action: AuthorizationActions.Create,
    });
    expect(controllerPostsService.changeGroupDate).not.toHaveBeenCalled();
  });

  it('rejects moving a draft back to scheduled and creating a post at the monthly cap with 402', async () => {
    const { service } = buildPermissions({
      tier: 'STARTER',
      postsUsed: pricing.STARTER.posts_per_month,
    });
    const guard = new PoliciesGuard(reflector, service);
    const controllerPostsService = {
      changePostStatus: vi.fn(),
      validateAndCreatePost: vi.fn(),
    };
    const controller = new PostsController(
      controllerPostsService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      service as any,
      {} as any,
      {} as any
    );

    await expect(
      guard.canActivate(
        contextFor(PostsController.prototype.changePostStatus, {
          path: '/posts/post-1/status',
          org,
        })
      )
    ).resolves.toBe(true);
    const err = await controller
      .changePostStatus(org, 'post-1', { status: 'schedule' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubscriptionException);
    expect(err.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
    expect(err.getResponse()).toMatchObject({
      section: Sections.POSTS_PER_MONTH,
      action: AuthorizationActions.Create,
    });
    expect(controllerPostsService.changePostStatus).not.toHaveBeenCalled();

    await paymentRequired(
      guard,
      PostsController.prototype.createPost,
      { path: '/posts', org },
      Sections.POSTS_PER_MONTH,
      AuthorizationActions.Create
    );
  });

  it('applies the same status rule to the public API route', async () => {
    const { service } = buildPermissions({
      tier: 'PRO',
      postsUsed: pricing.PRO.posts_per_month,
    });
    const guard = new PoliciesGuard(reflector, service);
    const postsService = {
      changePostStatus: vi.fn().mockResolvedValue({ id: 'post-1', state: 'DRAFT' }),
    };
    const controller = new PublicIntegrationsController(
      {} as any,
      postsService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      service as any,
      {} as any,
      {} as any
    );

    expect(
      Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        PublicIntegrationsController.prototype.changePostStatus
      )
    ).toEqual([
      [AuthorizationActions.Create, Sections.API],
      [AuthorizationActions.Update, Sections.POSTS_PER_MONTH],
    ]);

    const request = {
      path: '/public/v1/posts/post-1/status',
      authSource: 'api-key',
      org,
    };
    await expect(
      guard.canActivate(
        contextFor(
          PublicIntegrationsController.prototype.changePostStatus,
          request
        )
      )
    ).resolves.toBe(true);
    await expect(
      controller.changePostStatus(org, 'post-1', { status: 'draft' })
    ).resolves.toEqual({ id: 'post-1', state: 'DRAFT' });
    expect(postsService.changePostStatus).toHaveBeenCalledWith(
      'org-1',
      'post-1',
      'draft'
    );

    postsService.changePostStatus.mockClear();
    const err = await controller
      .changePostStatus(org, 'post-1', { status: 'schedule' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubscriptionException);
    expect(err.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
    expect(err.getResponse()).toMatchObject({
      section: Sections.POSTS_PER_MONTH,
      action: AuthorizationActions.Create,
    });
    expect(postsService.changePostStatus).not.toHaveBeenCalled();
  });
});
