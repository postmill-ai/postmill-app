import { describe, it, expect, vi } from 'vitest';
import 'reflect-metadata';
import { DiscordProvider } from '@postmill-ai/provider-discord';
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

  it('propagates a credential lookup failure without updating the local row', async () => {
    const changeNickname = vi.fn();
    const manager = {
      getSocialIntegration: vi.fn().mockResolvedValue({ changeNickname }),
      requireClientInformation: vi
        .fn()
        .mockRejectedValue(new Error('Provider discord is not configured')),
      invalidateIntegrationListCache: vi.fn(),
    };
    const service = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      updateNameAndUrl: vi.fn(),
    };
    const controller = new IntegrationsController(
      manager as any,
      service as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      controller.setNickname(org, 'int-1', { name: 'New Name' })
    ).rejects.toThrow('Provider discord is not configured');

    expect(changeNickname).not.toHaveBeenCalled();
    expect(service.updateNameAndUrl).not.toHaveBeenCalled();
    expect(manager.invalidateIntegrationListCache).not.toHaveBeenCalled();
  });

  it('updates the local row when Discord accepts the rename with 200 JSON', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => ({
      status: 200,
      text: vi.fn(async () => JSON.stringify({ nick: 'New Name' })),
    }));
    const changeNickname = vi.fn(provider.changeNickname.bind(provider));
    const manager = {
      getSocialIntegration: vi.fn().mockResolvedValue({ changeNickname }),
      requireClientInformation: vi.fn().mockResolvedValue({
        token: 'second-bot-token',
      }),
      invalidateIntegrationListCache: vi.fn(),
    };
    const service = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      updateNameAndUrl: vi.fn().mockResolvedValue({
        id: 'int-1',
        name: 'New Name',
        picture: '',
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
    });

    expect(service.updateNameAndUrl).toHaveBeenCalledWith(
      'org-1',
      'int-1',
      'New Name',
      ''
    );
    expect(manager.invalidateIntegrationListCache).toHaveBeenCalledWith('org-1');
    expect(result).toEqual({ id: 'int-1', name: 'New Name', picture: '' });
  });

  it('does not update the local row when Discord rejects the rename with 401', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => ({
      status: 401,
      json: async () => ({ message: '401: Unauthorized', code: 0 }),
    }));
    const changeNickname = vi.fn(provider.changeNickname.bind(provider));
    const manager = {
      getSocialIntegration: vi.fn().mockResolvedValue({ changeNickname }),
      requireClientInformation: vi.fn().mockResolvedValue({ token: '' }),
      invalidateIntegrationListCache: vi.fn(),
    };
    const service = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      updateNameAndUrl: vi.fn(),
    };
    const controller = new IntegrationsController(
      manager as any,
      service as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      controller.setNickname(org, 'int-1', { name: 'Local only' })
    ).rejects.toThrow('HTTP 401');

    expect(changeNickname).toHaveBeenCalled();
    expect(service.updateNameAndUrl).not.toHaveBeenCalled();
    expect(manager.invalidateIntegrationListCache).not.toHaveBeenCalled();
  });
});
