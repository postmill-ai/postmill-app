import { describe, it, expect, vi } from 'vitest';
import 'reflect-metadata';
import { IntegrationsController } from './integrations.controller';

describe('IntegrationsController.setNickname', () => {
  const org = { id: 'org-1' } as any;
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerIdentifier: 'discord',
    internalId: 'guild-123',
    token: 'oauth-token',
    providerConfigId: 'cfg-second',
  } as any;

  it('resolves the bound config credentials and forwards them with the integration row', async () => {
    const changeNickname = vi.fn().mockResolvedValue({ name: 'New Name' });
    const changeProfilePicture = vi
      .fn()
      .mockResolvedValue({ url: 'https://cdn.example/pic.png' });
    const clientInformation = {
      client_id: 'second-id',
      client_secret: 'second-secret',
      instanceUrl: '',
      token: 'second-bot-token',
      version: 'v1',
    };
    const manager = {
      getSocialIntegration: vi
        .fn()
        .mockResolvedValue({ changeNickname, changeProfilePicture }),
      requireClientInformation: vi.fn().mockResolvedValue(clientInformation),
      invalidateIntegrationListCache: vi.fn(),
    };
    const service = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      updateNameAndUrl: vi.fn().mockResolvedValue({
        id: 'int-1',
        name: 'New Name',
        picture: 'https://cdn.example/pic.png',
      }),
    };
    const controller = new IntegrationsController(
      manager as any,
      service as any,
      {} as any,
      {} as any,
      {} as any
    );

    const result = await controller.setNickname(org, 'int-1', {
      name: 'New Name',
      picture: 'https://cdn.example/pic.png',
    });

    expect(manager.requireClientInformation).toHaveBeenCalledWith(
      'discord',
      'org-1',
      'cfg-second'
    );
    expect(changeNickname).toHaveBeenCalledWith(
      'guild-123',
      'oauth-token',
      'New Name',
      integration,
      clientInformation
    );
    expect(service.updateNameAndUrl).toHaveBeenCalledWith(
      'org-1',
      'int-1',
      'New Name',
      'https://cdn.example/pic.png'
    );
    expect(manager.invalidateIntegrationListCache).toHaveBeenCalledWith('org-1');
    expect(result).toEqual({
      id: 'int-1',
      name: 'New Name',
      picture: 'https://cdn.example/pic.png',
    });
  });
});
