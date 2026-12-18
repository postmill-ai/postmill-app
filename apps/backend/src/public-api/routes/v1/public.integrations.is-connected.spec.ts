import { describe, it, expect, vi } from 'vitest';

vi.mock('@sentry/nestjs', () => ({ metrics: { count: vi.fn() } }));

import { PublicIntegrationsController } from './public.integrations.controller';

describe('PublicIntegrationsController.is-connected — active integration state', () => {
  const org = { id: 'org-1' } as any;

  const make = (connected: boolean) => {
    const integrationService = {
      hasActiveIntegration: vi.fn().mockResolvedValue(connected),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      integrationService,
      {}, // postsService
      {}, // fileService
      {}, // notificationService
      {}, // integrationManager
      {}, // refreshIntegrationService
      {}, // storageService
      {}, // aiDefaults
      {}, // aiMediaService
    );
    return { ctrl, integrationService };
  };

  it('reports connected: false when the organization has no active integration', async () => {
    const { ctrl, integrationService } = make(false);

    await expect(ctrl.getActiveIntegrations(org)).resolves.toEqual({
      connected: false,
    });
    expect(integrationService.hasActiveIntegration).toHaveBeenCalledWith('org-1');
  });

  it('reports connected: true only when an active integration exists', async () => {
    const { ctrl } = make(true);

    await expect(ctrl.getActiveIntegrations(org)).resolves.toEqual({
      connected: true,
    });
  });
});
