import { describe, it, expect, vi } from 'vitest';
import 'reflect-metadata';

vi.mock('@sentry/nestjs', () => ({ metrics: { count: vi.fn() } }));
// Keep file-type detection inert in controller unit tests.
vi.mock('file-type', () => ({ fromBuffer: vi.fn() }));
// The connect flow binds OAuth state in Redis; unit tests must not touch it.
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: vi.fn().mockResolvedValue('OK') },
}));

import { ProviderNotConfiguredError } from '@postmill-ai/nestjs-libraries/integrations/provider-not-configured.error';
import { PublicIntegrationsController } from './public.integrations.controller';

// 'direct' channels (Bluesky & co.) connect with ACCOUNT credentials entered in
// a form; they have no developer app, so requiring org/env client information
// makes them unconnectable. The public API must mirror the internal connect
// route: direct providers take the optional path and still reach
// generateAuthUrl, while genuine misconfiguration keeps its typed 409 mapping
// instead of being swallowed into an undifferentiated 500.
describe('PublicIntegrationsController.getIntegrationUrl — direct channels skip app-credential requirement', () => {
  const org = { id: 'org-1' } as any;

  const makeController = (provider: any, requireClientInformation?: any) => {
    const manager = {
      getAllowedSocialsIntegrations: () => ['bluesky', 'facebook'],
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      getClientInformation: vi.fn().mockResolvedValue(undefined),
      requireClientInformation:
        requireClientInformation ??
        vi.fn().mockResolvedValue({ client_id: 'app-id' }),
    };
    const controller = new (PublicIntegrationsController as any)(
      {}, // integrationService
      {}, // postsService
      {}, // fileService
      {}, // notificationService
      manager, // integrationManager
      {}, // refreshIntegrationService
      {}, // storageService
      {}, // aiDefaults
      {}, // aiMediaService
    );
    return { controller, manager };
  };

  it('authType "direct": uses optional getClientInformation and reaches generateAuthUrl', async () => {
    const provider = {
      setupDescriptor: { authType: 'direct' },
      generateAuthUrl: vi.fn().mockResolvedValue({
        url: 'https://bsky.app/oauth',
        codeVerifier: 'verifier',
        state: 'state-1',
      }),
    };
    const { controller, manager } = makeController(provider);

    const result = await controller.getIntegrationUrl('bluesky@v1', '', org);

    expect(result).toEqual({ url: 'https://bsky.app/oauth' });
    expect(manager.getClientInformation).toHaveBeenCalledWith(
      'bluesky',
      'org-1',
    );
    expect(manager.requireClientInformation).not.toHaveBeenCalled();
    expect(provider.generateAuthUrl).toHaveBeenCalledWith(undefined);
  });

  it('oauth2: still requires app credentials', async () => {
    const provider = {
      setupDescriptor: { authType: 'oauth2' },
      generateAuthUrl: vi.fn().mockResolvedValue({
        url: 'https://facebook.example/oauth',
        codeVerifier: 'verifier',
        state: 'state-2',
      }),
    };
    const { controller, manager } = makeController(provider);

    await controller.getIntegrationUrl('facebook@v1', '', org);

    expect(manager.requireClientInformation).toHaveBeenCalledWith(
      'facebook',
      'org-1',
    );
    expect(manager.getClientInformation).not.toHaveBeenCalled();
    expect(provider.generateAuthUrl).toHaveBeenCalledWith({
      client_id: 'app-id',
    });
  });

  it('genuine missing config propagates ProviderNotConfiguredError (typed 409, not 500)', async () => {
    const provider = {
      setupDescriptor: { authType: 'oauth2' },
      generateAuthUrl: vi.fn(),
    };
    const { controller } = makeController(
      provider,
      vi
        .fn()
        .mockRejectedValue(new ProviderNotConfiguredError('facebook', 'org-1')),
    );

    await expect(
      controller.getIntegrationUrl('facebook@v1', '', org),
    ).rejects.toBeInstanceOf(ProviderNotConfiguredError);
    expect(provider.generateAuthUrl).not.toHaveBeenCalled();
  });

  it('provider generateAuthUrl failures remain an undifferentiated 500', async () => {
    const provider = {
      setupDescriptor: { authType: 'direct' },
      generateAuthUrl: vi.fn().mockRejectedValue(new Error('boom')),
    };
    const { controller } = makeController(provider);

    await expect(
      controller.getIntegrationUrl('bluesky@v1', '', org),
    ).rejects.toMatchObject({ status: 500 });
  });
});
