import { describe, it, expect, vi } from 'vitest';
import 'reflect-metadata';
import { IntegrationsController } from './integrations.controller';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';

// A reconnect only sends the channel row id (`refresh`), never the user-chosen
// host. The backend must resolve that host from the channel's encrypted
// `customInstanceDetails`, or Mastodon-family reconnects always fail with
// "Missing external url".
describe('IntegrationsController.getIntegrationUrl — refresh resolves the stored instance URL', () => {
  const org = { id: 'org-1' } as any;
  const storedDetails = {
    client_id: 'instance-app-id',
    client_secret: 'instance-app-secret',
    instanceUrl: 'https://fosstodon.org',
  };

  const makeController = (options?: {
    integration?: { externalUrl?: () => Promise<unknown>; setupDescriptor?: { authType: string } };
    existing?: Record<string, unknown> | null;
  }) => {
    const manager = {
      getAllowedSocialsIntegrations: () => ['mastodon'],
      getSocialIntegration: vi.fn().mockResolvedValue(
        options?.integration ?? {
          externalUrl: vi.fn(),
          setupDescriptor: { authType: 'direct' },
        }
      ),
      getClientInformation: vi.fn().mockResolvedValue(undefined),
      requireClientInformation: vi.fn().mockResolvedValue({}),
      // Exercise the real decrypt-and-merge helper, not a stub: the stored blob
      // is what production reads.
      mergeExternalInstanceDetails:
        IntegrationManager.prototype.mergeExternalInstanceDetails,
      generateAuthUrl: vi.fn().mockResolvedValue({
        url: 'https://fosstodon.org/oauth/authorize?x=1',
      }),
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(
        options?.existing === undefined
          ? {
              id: 'channel-1',
              organizationId: 'org-1',
              providerIdentifier: 'mastodon',
              customInstanceDetails: AuthService.fixedEncryption(
                JSON.stringify(storedDetails)
              ),
            }
          : options.existing
      ),
    };
    const controller = new IntegrationsController(
      manager as any,
      integrationService as any,
      {} as any, // PostsService
      {} as any, // CampaignsService
      {} as any // SubscriptionService
    );
    return { controller, manager, integrationService };
  };

  it('uses the stored instance URL and returns the auth url', async () => {
    const { controller, manager, integrationService } = makeController();

    const result = await controller.getIntegrationUrl(
      'mastodon',
      'channel-1',
      '',
      '',
      '',
      '',
      '',
      org
    );

    expect(integrationService.getIntegrationById).toHaveBeenCalledWith(
      'org-1',
      'channel-1'
    );
    expect(manager.generateAuthUrl).toHaveBeenCalledWith(
      'mastodon',
      'org-1',
      undefined,
      expect.objectContaining({
        externalUrl: 'https://fosstodon.org',
        refresh: 'channel-1',
      })
    );
    expect(result).toEqual({
      url: 'https://fosstodon.org/oauth/authorize?x=1',
    });
  });

  it('prefers an explicit externalUrl over the stored one', async () => {
    const { controller, manager, integrationService } = makeController();

    await controller.getIntegrationUrl(
      'mastodon',
      'channel-1',
      'https://other.example',
      '',
      '',
      '',
      '',
      org
    );

    expect(integrationService.getIntegrationById).not.toHaveBeenCalled();
    expect(manager.generateAuthUrl).toHaveBeenCalledWith(
      'mastodon',
      'org-1',
      undefined,
      expect.objectContaining({ externalUrl: 'https://other.example' })
    );
  });

  it('does not trust another provider’s stored instance URL', async () => {
    const { controller, manager } = makeController({
      existing: {
        id: 'channel-1',
        organizationId: 'org-1',
        providerIdentifier: 'akkoma',
        customInstanceDetails: AuthService.fixedEncryption(
          JSON.stringify(storedDetails)
        ),
      },
    });

    await expect(
      controller.getIntegrationUrl(
        'mastodon',
        'channel-1',
        '',
        '',
        '',
        '',
        '',
        org
      )
    ).rejects.toThrow('Missing external url');
    expect(manager.generateAuthUrl).not.toHaveBeenCalled();
  });
});
