import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { IntegrationsController } from './integrations.controller';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

describe('IntegrationsController.setNickname channel egress', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerConfigId: 'cfg-1',
    providerIdentifier: 'x',
    internalId: 'internal-1',
    token: 'token-1',
  } as any;
  const dispatcher = { id: 'vpn-dispatcher-1' };

  const build = (vpn: boolean) => {
    const pictureSeen: unknown[] = [];
    const nicknameSeen: unknown[] = [];
    const manager = {
      getSocialIntegration: vi.fn().mockResolvedValue({
        changeProfilePicture: vi.fn(async () => {
          pictureSeen.push(getVpnDispatcher());
          return { url: 'https://cdn.example/avatar.png' };
        }),
        changeNickname: vi.fn(async () => {
          nicknameSeen.push(getVpnDispatcher());
          return { name: 'New name' };
        }),
      }),
      invalidateIntegrationListCache: vi.fn(),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      updateNameAndUrl: vi.fn().mockResolvedValue({ success: true }),
    };
    const egress = new ChannelEgressService(
      {
        getVpnSelectionForIntegration: vi.fn().mockResolvedValue(
          vpn
            ? {
                identifier: 'custom-proxy',
                regionId: 'region-1',
                vpnVersion: 'v1',
              }
            : null
        ),
      } as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(dispatcher) } as any
    );
    const controller = new IntegrationsController(
      manager as any,
      integrationService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      egress
    );

    return { controller, pictureSeen, nicknameSeen };
  };

  it.each([true, false])(
    'runs avatar and nickname updates with VPN=%s',
    async (vpn) => {
      const { controller, pictureSeen, nicknameSeen } = build(vpn);

      await expect(
        controller.setNickname({ id: 'org-1' } as any, 'int-1', {
          picture: 'https://cdn.example/avatar.png',
          name: 'New name',
        })
      ).resolves.toEqual({ success: true });

      const expected = vpn ? dispatcher : undefined;
      expect(pictureSeen).toEqual([expected]);
      expect(nicknameSeen).toEqual([expected]);
      expect(getVpnDispatcher()).toBeUndefined();
    }
  );
});
