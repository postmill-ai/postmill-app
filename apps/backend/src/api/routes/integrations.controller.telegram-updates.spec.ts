import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Organization } from '@prisma/client';

const getBotId = vi.fn();
const getBotMe = vi.fn();
const getClientInformation = vi.fn();
const getQueuedCommentCursor = vi.fn();
const persistQueuedCommentReplies = vi.fn();

vi.mock('@postmill-ai/provider-telegram', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@postmill-ai/provider-telegram')>();
  return {
    ...actual,
    TelegramProvider: class {
      getBotId = getBotId;
      getBotMe = getBotMe;
    },
  };
});

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service', () => ({
  PostsService: class {},
}));
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.service',
  () => ({ CampaignsService: class {} })
);
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);

import { IntegrationsController } from './integrations.controller';

const org = { id: 'org-1' } as Organization;

describe('IntegrationsController.getUpdates', () => {
  let controller: IntegrationsController;

  beforeEach(() => {
    vi.clearAllMocks();
    getBotMe.mockResolvedValue(undefined);
    getClientInformation.mockResolvedValue({ client_id: 'shared-bot' });
    getQueuedCommentCursor.mockResolvedValue(undefined);
    persistQueuedCommentReplies.mockResolvedValue(undefined);
    controller = new IntegrationsController(
      { getClientInformation } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { getQueuedCommentCursor, persistQueuedCommentReplies } as any
    );
  });

  it("returns a 409 with a stable code when the bot's webhook belongs to another org", async () => {
    getBotId.mockRejectedValue(
      new Error("ETELEGRAM: 409 Conflict: can't use getUpdates method while webhook is active")
    );

    const error = await controller
      .getUpdates({ word: 'ab12' } as any, org)
      .catch((err) => err);

    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toMatchObject({
      code: 'telegram_webhook_conflict',
    });
  });

  it('still degrades every other poll failure to an empty response', async () => {
    getBotId.mockRejectedValue(new Error('ETELEGRAM: 500 Internal Server Error'));

    await expect(
      controller.getUpdates({ word: 'ab12' } as any, org)
    ).resolves.toEqual({});
  });

  it('scopes env-bot connect replies to unbound integrations', async () => {
    getBotId.mockImplementation(async (_query, _integration, _info, options) => {
      await options.persistReplies({ updates: [], nextCursor: '9' });
      return { updates: [], nextCursor: '9' };
    });

    await controller.getUpdates({ word: 'ab12' } as any, org);

    expect(persistQueuedCommentReplies).toHaveBeenCalledWith(
      'telegram',
      [],
      '9',
      { client_id: 'shared-bot' },
      null
    );
  });

  it('does not scope replies to unbound integrations when no env bot credentials resolved', async () => {
    // `getClientInformation` warms the per-org cache, then returns undefined
    // when no platform env bot exists. `getBotId` falls back to that warmed BYO
    // credential, so its replies must not be restricted to providerConfigId null.
    getClientInformation.mockResolvedValue(undefined);
    getBotId.mockImplementation(async (_query, _integration, _info, options) => {
      await options.persistReplies({ updates: [], nextCursor: '10' });
      return { updates: [], nextCursor: '10' };
    });

    await controller.getUpdates({ word: 'ab12' } as any, org);

    expect(persistQueuedCommentReplies).toHaveBeenCalledTimes(1);
    const providerConfigId = persistQueuedCommentReplies.mock.calls[0][4];
    expect(providerConfigId).not.toBeNull();
    expect(providerConfigId).toBeUndefined();
  });
});
