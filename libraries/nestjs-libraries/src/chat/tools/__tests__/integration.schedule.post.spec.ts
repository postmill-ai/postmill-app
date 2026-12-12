import 'reflect-metadata';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { IntegrationSchedulePostTool } from '../integration.schedule.post';
import { executeTool, makeUser, makeOrganization } from './tool-test.harness';

const user = makeUser();

const baseInput = {
  socialPost: [
    {
      integrationId: 'int-1',
      isPremium: false,
      date: '2026-07-05T12:00:00Z',
      shortLink: false,
      type: 'schedule',
      postsAndComments: [{ content: '<p>Hello</p>', attachments: [] }],
      settings: [],
    },
  ],
};

function makeServices(overrides: {
  posts?: Record<string, any>;
  integration?: Record<string, any>;
  guardrail?: Record<string, any>;
  subscription?: Record<string, any>;
} = {}) {
  const postsService = {
    validatePosts: vi.fn().mockResolvedValue([
      { name: 'Int One', emptyContent: false, valid: true, errors: true, tooLong: false },
    ]),
    createPost: vi.fn().mockResolvedValue([{ postId: 'p-1', integration: 'int-1' }]),
    countPostsFromDay: vi.fn().mockResolvedValue(0),
    ...overrides.posts,
  };
  const integrationService = {
    getIntegrationById: vi.fn().mockResolvedValue({
      id: 'int-1',
      name: 'Int One',
      providerIdentifier: 'x',
      disabled: false,
      refreshNeeded: false,
    }),
    ...overrides.integration,
  };
  const guardrailService = {
    checkOutput: vi.fn().mockImplementation(async (c: string) => c),
    ...overrides.guardrail,
  };
  const subscriptionService = {
    getSubscriptionByOrganizationId: vi
      .fn()
      .mockResolvedValue({ subscriptionTier: 'STARTER' }),
    getSubscription: vi.fn().mockResolvedValue({ createdAt: new Date() }),
    ...overrides.subscription,
  };
  return { postsService, integrationService, guardrailService, subscriptionService };
}

describe('IntegrationSchedulePostTool', () => {
  const originalStripe = process.env.STRIPE_PUBLISHABLE_KEY;
  afterEach(() => {
    if (originalStripe === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = originalStripe;
  });

  it('throws via parseOrg when the org context has no id (fail-closed) and never touches any service', async () => {
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices();
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    await expect(
      executeTool(tool, {
        inputData: baseInput,
        organization: { name: 'No Id Org' }, // missing id
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow('Organization context missing id');

    expect(guardrailService.checkOutput).not.toHaveBeenCalled();
    expect(integrationService.getIntegrationById).not.toHaveBeenCalled();
    expect(postsService.validatePosts).not.toHaveBeenCalled();
    expect(postsService.createPost).not.toHaveBeenCalled();
  });

  it('1.3 — returns a quota error and never creates when the org is at its POSTS_PER_MONTH cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        posts: { countPostsFromDay: vi.fn().mockResolvedValue(400) }, // STANDARD limit = 400
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    // The tool surfaces the error to the model (schema wraps a bare `{ errors }`
    // return, but the quota text is always present in the payload).
    expect(JSON.stringify(result)).toMatch(/Monthly post limit/i);
    expect(postsService.createPost).not.toHaveBeenCalled();
  });

  it('1.3 — allows creation when under the cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        posts: {
          countPostsFromDay: vi.fn().mockResolvedValue(5),
          validatePosts: vi.fn().mockResolvedValue([
            { name: 'Int One', emptyContent: false, valid: true, errors: true, tooLong: false },
          ]),
          createPost: vi.fn().mockResolvedValue([{ postId: 'p-1', integration: 'int-1' }]),
        },
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(result.output).toBeTruthy();
    expect(postsService.createPost).toHaveBeenCalledTimes(1);
  });

  it('KAN-1113 — applies purchased extraPosts instead of the raw plan cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        subscription: {
          getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
            subscriptionTier: 'STARTER',
            totalChannels: 3,
            extraStorageGb: 0,
            extraVideoExports: 0,
            extraChannels: 0,
            extraTeamMembers: 0,
            extraPosts: 500,
            extraBrandKits: 0,
            extraWebhooks: 0,
            extraCompetitors: 0,
            limitOverrides: null,
            createdAt: new Date(),
          }),
        },
        // 400 used: above the raw STARTER cap (100), below 100 + 500.
        posts: { countPostsFromDay: vi.fn().mockResolvedValue(400) },
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(result.output).toBeTruthy();
    expect(postsService.createPost).toHaveBeenCalledTimes(1);
  });

  it('KAN-1113 — honors a manual posts_per_month limit override', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        subscription: {
          getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
            subscriptionTier: 'STARTER',
            totalChannels: 3,
            extraStorageGb: 0,
            extraVideoExports: 0,
            extraChannels: 0,
            extraTeamMembers: 0,
            extraPosts: 0,
            extraBrandKits: 0,
            extraWebhooks: 0,
            extraCompetitors: 0,
            limitOverrides: { posts_per_month: 500 },
            createdAt: new Date(),
          }),
        },
        // 400 used: above the raw STARTER cap (100), below the 500 override.
        posts: { countPostsFromDay: vi.fn().mockResolvedValue(400) },
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(result.output).toBeTruthy();
    expect(postsService.createPost).toHaveBeenCalledTimes(1);
  });

  it('KAN-1113 — still rejects at the overridden cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        subscription: {
          getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
            subscriptionTier: 'STARTER',
            totalChannels: 3,
            extraStorageGb: 0,
            extraVideoExports: 0,
            extraChannels: 0,
            extraTeamMembers: 0,
            extraPosts: 500,
            extraBrandKits: 0,
            extraWebhooks: 0,
            extraCompetitors: 0,
            limitOverrides: { posts_per_month: 42 },
            createdAt: new Date(),
          }),
        },
        posts: { countPostsFromDay: vi.fn().mockResolvedValue(42) },
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(JSON.stringify(result)).toMatch(/Monthly post limit/i);
    expect(postsService.createPost).not.toHaveBeenCalled();
  });

  it('KAN-1113 — falls back to the STARTER cap when the org has no subscription', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        subscription: {
          getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
        },
        posts: { countPostsFromDay: vi.fn().mockResolvedValue(5) },
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(result.output).toBeTruthy();
    expect(postsService.createPost).toHaveBeenCalledTimes(1);
  });

  it('KAN-1113 — a lapsed dunning grace window downgrades to the STARTER cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        subscription: {
          getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
            subscriptionTier: 'TEAM',
            totalChannels: 30,
            extraStorageGb: 0,
            extraVideoExports: 0,
            extraChannels: 0,
            extraTeamMembers: 0,
            extraPosts: 0,
            extraBrandKits: 0,
            extraWebhooks: 0,
            extraCompetitors: 0,
            limitOverrides: null,
            gracePeriodEnd: new Date(Date.now() - 60 * 1000),
            createdAt: new Date(),
          }),
        },
        // 150 used: allowed by raw TEAM (unlimited), blocked by STARTER (100).
        posts: { countPostsFromDay: vi.fn().mockResolvedValue(150) },
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(JSON.stringify(result)).toMatch(/Monthly post limit/i);
    expect(postsService.createPost).not.toHaveBeenCalled();
  });

  it('KAN-1113 — keeps the paid cap while the grace window is still open', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        subscription: {
          getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
            subscriptionTier: 'TEAM',
            totalChannels: 30,
            extraStorageGb: 0,
            extraVideoExports: 0,
            extraChannels: 0,
            extraTeamMembers: 0,
            extraPosts: 0,
            extraBrandKits: 0,
            extraWebhooks: 0,
            extraCompetitors: 0,
            limitOverrides: null,
            gracePeriodEnd: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            createdAt: new Date(),
          }),
        },
        posts: { countPostsFromDay: vi.fn().mockResolvedValue(150) },
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(result.output).toBeTruthy();
    expect(postsService.createPost).toHaveBeenCalledTimes(1);
  });

  it('4.2d — refuses to schedule onto a disabled/refresh-needed channel', async () => {
    const { postsService, integrationService, guardrailService, subscriptionService } =
      makeServices({
        integration: {
          getIntegrationById: vi.fn().mockResolvedValue({
            id: 'int-1',
            name: 'Int One',
            providerIdentifier: 'x',
            disabled: false,
            refreshNeeded: true,
          }),
        },
      });
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(JSON.stringify(result)).toMatch(/disconnected or needs reauthentication/i);
    expect(postsService.createPost).not.toHaveBeenCalled();
  });
});

describe('IntegrationSchedulePostTool — settings.__type is server-owned', () => {
  it('overrides a model-supplied __type with the resolved channel provider in validation AND creation', async () => {
    const { postsService, integrationService, guardrailService, subscriptionService } = makeServices();
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any,
      subscriptionService as any
    );
    // gpt-4.1-mini live: sent `__type: "post"` → validatePosts 404'd "Unknown integration: post".
    const input = {
      socialPost: [
        {
          ...baseInput.socialPost[0],
          settings: [
            { key: '__type', value: 'post' },
            { key: 'channel', value: 'C123' },
          ],
        },
      ],
    };

    await executeTool(tool, {
      inputData: input,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    const validated = postsService.validatePosts.mock.calls[0][1][0];
    expect(validated.settings).toMatchObject({ __type: 'x', channel: 'C123' });
    const created = postsService.createPost.mock.calls[0][1];
    expect(created.posts[0].settings).toMatchObject({ __type: 'x', channel: 'C123' });
  });
});
