import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import type { Organization } from '@prisma/client';
import { IntegrationsController } from './integrations.controller';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

const org = { id: 'org-1' } as Organization;
const HOUR = 60 * 60 * 1000;

function makeController(subscription: Record<string, unknown> | null) {
  const integrationService = {
    enableChannel: vi.fn().mockResolvedValue({ id: 'channel-1' }),
  };
  const manager = { invalidateIntegrationListCache: vi.fn() };
  const subscriptionService = {
    getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(subscription),
  };
  const controller = new IntegrationsController(
    manager as any,
    integrationService as any,
    {} as any,
    {} as any,
    subscriptionService as any
  );
  return { controller, integrationService, manager, subscriptionService };
}

describe('IntegrationsController.enableChannel — effective channel cap', () => {
  it('uses the paid tier plus add-ons for a live subscription', async () => {
    const { controller, integrationService, manager } = makeController({
      subscriptionTier: 'PRO',
      totalChannels: pricing.PRO.channel,
      extraChannels: 2,
    });

    await controller.enableChannel(org, { id: 'channel-1' } as any);

    expect(integrationService.enableChannel).toHaveBeenCalledWith(
      'org-1',
      pricing.PRO.channel + 2,
      'channel-1'
    );
    expect(manager.invalidateIntegrationListCache).toHaveBeenCalledWith('org-1');
  });

  it('falls back to STARTER capacity when the dunning grace window has lapsed', async () => {
    const { controller, integrationService } = makeController({
      subscriptionTier: 'TEAM',
      totalChannels: pricing.TEAM.channel,
      extraChannels: 5,
      gracePeriodEnd: new Date(Date.now() - HOUR),
    });

    await controller.enableChannel(org, { id: 'channel-1' } as any);

    expect(integrationService.enableChannel).toHaveBeenCalledWith(
      'org-1',
      pricing.STARTER.channel,
      'channel-1'
    );
  });

  it('falls back to STARTER capacity when a scheduled cancellation is past its slack window', async () => {
    const { controller, integrationService } = makeController({
      subscriptionTier: 'PRO',
      totalChannels: pricing.PRO.channel,
      cancelAt: new Date(Date.now() - 25 * HOUR),
    });

    await controller.enableChannel(org, { id: 'channel-1' } as any);

    expect(integrationService.enableChannel).toHaveBeenCalledWith(
      'org-1',
      pricing.STARTER.channel,
      'channel-1'
    );
  });

  it('keeps the paid tier for a period-end cancellation that is still current', async () => {
    const { controller, integrationService } = makeController({
      subscriptionTier: 'PRO',
      totalChannels: pricing.PRO.channel,
      cancelAt: new Date(Date.now() + HOUR),
    });

    await controller.enableChannel(org, { id: 'channel-1' } as any);

    expect(integrationService.enableChannel).toHaveBeenCalledWith(
      'org-1',
      pricing.PRO.channel,
      'channel-1'
    );
  });

  it('uses STARTER capacity when the org has no subscription row', async () => {
    const { controller, integrationService } = makeController(null);

    await controller.enableChannel(org, { id: 'channel-1' } as any);

    expect(integrationService.enableChannel).toHaveBeenCalledWith(
      'org-1',
      pricing.STARTER.channel,
      'channel-1'
    );
  });
});
