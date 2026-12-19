import 'reflect-metadata';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { HttpStatus } from '@nestjs/common';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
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
} = {}) {
  const postsService = {
    validatePosts: vi.fn().mockResolvedValue([
      { name: 'Int One', emptyContent: false, valid: true, errors: true, tooLong: false },
    ]),
    createPost: vi.fn().mockResolvedValue([{ postId: 'p-1', integration: 'int-1' }]),
    enforcePostsBudget: vi.fn().mockResolvedValue(undefined),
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
  return { postsService, integrationService, guardrailService };
}

function makeBudgetPostsService(used: number) {
  const postRepository = {
    countPostsFromDay: vi.fn().mockResolvedValue(used),
    countExistingPostsByIds: vi.fn().mockResolvedValue(0),
    createOrUpdatePosts: vi.fn(async (...args: any[]) =>
      (args[3] as any[]).map(() => ({
        posts: [{
          id: 'p-1',
          state: 'QUEUE',
          integration: { providerVersion: 'v1' },
        }],
      }))
    ),
  };
  const subscriptionService = {
    getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
    getOrganizationCreatedAt: vi.fn().mockResolvedValue(new Date()),
  };
  const service = new PostsService(
    postRepository as any,
    {} as any,
    {
      getSocialIntegration: vi.fn().mockResolvedValue({
        stripLinks: vi.fn().mockReturnValue(false),
      }),
    } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { enqueueIndexJob: vi.fn() } as any,
    {} as any,
    {} as any,
    {} as any,
    subscriptionService as any
  );
  vi.spyOn(service, 'validatePosts').mockResolvedValue([
    { name: 'Int One', emptyContent: false, valid: true, errors: true, tooLong: false },
  ] as any);
  vi.spyOn(service, 'startWorkflow').mockResolvedValue(undefined);

  return { service, postRepository, subscriptionService };
}

describe('IntegrationSchedulePostTool', () => {
  const originalStripe = process.env.STRIPE_PUBLISHABLE_KEY;
  afterEach(() => {
    if (originalStripe === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = originalStripe;
  });

  it('throws via parseOrg when the org context has no id (fail-closed) and never touches any service', async () => {
    const { postsService, integrationService, guardrailService } =
      makeServices();
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any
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

  it('1.3 — refuses with the shared 402 message when an org without a subscription is at its cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const message = 'Posts per month limit reached (100). This request would create 1 post(s).';
    const { service: postsService, postRepository, subscriptionService } =
      makeBudgetPostsService(100);
    const { integrationService, guardrailService } = makeServices();
    const tool = new IntegrationSchedulePostTool(
      postsService,
      integrationService as any,
      guardrailService as any
    );

    await expect(
      executeTool(tool, {
        inputData: baseInput,
        organization: makeOrganization(),
        user,
        access: { mode: 'user' },
      })
    ).rejects.toMatchObject({
      status: HttpStatus.PAYMENT_REQUIRED,
      response: { message },
    });
    expect(subscriptionService.getSubscriptionByOrganizationId).toHaveBeenCalledWith('org-test-1');
    expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
  });

  it('1.3 — allows an org without a subscription to create when under the cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const { service: postsService, postRepository, subscriptionService } =
      makeBudgetPostsService(5);
    const { integrationService, guardrailService } = makeServices();
    const tool = new IntegrationSchedulePostTool(
      postsService,
      integrationService as any,
      guardrailService as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: makeOrganization(),
      user,
      access: { mode: 'user' },
    });

    expect(result.output).toBeTruthy();
    expect(subscriptionService.getSubscriptionByOrganizationId).toHaveBeenCalledWith('org-test-1');
    expect(postRepository.createOrUpdatePosts).toHaveBeenCalledTimes(1);
  });

  it('1.3 — checks the whole non-draft batch before creating anything', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const message = 'Posts per month limit reached (100). This request would create 2 post(s).';
    const { service: postsService, postRepository } = makeBudgetPostsService(99);
    const { integrationService, guardrailService } = makeServices();
    const tool = new IntegrationSchedulePostTool(
      postsService,
      integrationService as any,
      guardrailService as any
    );

    await expect(
      executeTool(tool, {
        inputData: {
          socialPost: [baseInput.socialPost[0], baseInput.socialPost[0]],
        },
        organization: makeOrganization(),
        user,
        access: { mode: 'user' },
      })
    ).rejects.toMatchObject({
      status: HttpStatus.PAYMENT_REQUIRED,
      response: { message },
    });
    expect(postRepository.createOrUpdatePosts).not.toHaveBeenCalled();
  });

  it('4.2d — refuses to schedule onto a disabled/refresh-needed channel', async () => {
    const { postsService, integrationService, guardrailService } =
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
      guardrailService as any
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
    const { postsService, integrationService, guardrailService } = makeServices();
    const tool = new IntegrationSchedulePostTool(
      postsService as any,
      integrationService as any,
      guardrailService as any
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
