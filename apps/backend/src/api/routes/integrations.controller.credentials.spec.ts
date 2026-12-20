import { describe, expect, it, vi } from 'vitest';
import 'reflect-metadata';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { IntegrationsController } from './integrations.controller';

describe('IntegrationsController.prepareChannelCredentials', () => {
  const org = { id: 'org-1' } as any;

  const makeController = (options: {
    allowed?: string[];
    prepare?: ReturnType<typeof vi.fn>;
  } = {}) => {
    const prepare = options.prepare ?? vi.fn().mockResolvedValue(undefined);
    const manager = {
      getAllowedSocialsIntegrations: () =>
        options.allowed ?? ['bluesky', 'skool'],
      prepareChannelCredentials: prepare,
    };
    const controller = new IntegrationsController(
      manager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    return { controller, prepare };
  };

  it('stores direct-channel credentials under the state for the current org', async () => {
    const { controller, prepare } = makeController();

    const result = await controller.prepareChannelCredentials(
      'bluesky',
      {
        state: 'state-1',
        credentials: { identifier: 'me.bsky.social', password: 'app-password' },
      },
      org
    );

    expect(result).toEqual({ ok: true });
    expect(prepare).toHaveBeenCalledWith('bluesky', 'org-1', 'state-1', {
      identifier: 'me.bsky.social',
      password: 'app-password',
    });
  });

  it('requires channels:create like the other channel-connect routes', () => {
    expect(
      Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        IntegrationsController.prototype.prepareChannelCredentials
      )
    ).toEqual({ resource: 'channels', action: 'create' });
  });

  it('rejects providers that are not allowed before touching the manager', async () => {
    const { controller, prepare } = makeController({ allowed: ['bluesky'] });

    await expect(
      controller.prepareChannelCredentials(
        'not-a-provider',
        { state: 'state-1', credentials: { apiKey: 'key' } },
        org
      )
    ).rejects.toMatchObject({ status: 400 });

    expect(prepare).not.toHaveBeenCalled();
  });
});
