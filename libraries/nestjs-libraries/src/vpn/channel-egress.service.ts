import { Injectable, Logger } from '@nestjs/common';
import { Integration } from '@prisma/client';
import type { Dispatcher } from 'undici';
import { OrgProviderConfigService } from '@postmill-ai/nestjs-libraries/database/prisma/provider-configs/org-provider-config.service';
import { OrgVpnConfigService } from '@postmill-ai/nestjs-libraries/vpn/org-vpn-config.service';
import { VpnDispatcherService } from '@postmill-ai/nestjs-libraries/vpn/vpn-dispatcher.service';
import { runWithVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

@Injectable()
export class ChannelEgressService {
  private readonly _logger = new Logger(ChannelEgressService.name);

  constructor(
    private readonly _orgProviderConfigService: OrgProviderConfigService,
    private readonly _orgVpnConfigService: OrgVpnConfigService,
    private readonly _vpnDispatcherService: VpnDispatcherService
  ) {}

  async run<T>(
    integration: Integration,
    operation: () => Promise<T> | T
  ): Promise<T> {
    const dispatcher = await this.resolve(integration);
    return runWithVpnDispatcher(dispatcher, operation);
  }

  async resolve(integration: Integration): Promise<Dispatcher | undefined> {
    try {
      const selection = await this._orgProviderConfigService.getVpnSelectionForIntegration(
        integration.organizationId,
        integration.providerConfigId,
        integration.providerIdentifier
      );
      if (!selection) return undefined;

      const resolved = await this._orgVpnConfigService.resolveProxyForChannel(
        integration.organizationId,
        selection.identifier,
        selection.regionId,
        selection.vpnVersion
      );
      if (!resolved) return undefined;

      return this._vpnDispatcherService.get(
        integration.organizationId,
        selection.identifier,
        resolved
      );
    } catch (err) {
      this._logger.warn(
        `VPN dispatcher resolution failed for integration ${integration.id}: ${(err as Error)?.message}`
      );
      return undefined;
    }
  }
}
