import { Injectable } from '@nestjs/common';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { Integration } from '@prisma/client';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';

@Injectable()
export class IntegrationsActivity {
  constructor(
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _channelEgressService: ChannelEgressService
  ) {}

  async getIntegrationsById(id: string, orgId: string) {
    const integration = await this._integrationService.getIntegrationById(orgId, id);
    if (!integration) return null;

    const { organizationId, tokenExpiration, deletedAt, refreshNeeded } = integration;
    return { id, organizationId, tokenExpiration, deletedAt, refreshNeeded };
  }

  // The scheduled refresh worker runs outside a publish, so without this wrap
  // its token endpoint is reached from the server IP even for a VPN channel.
  async refreshToken(integrationRef: Pick<Integration, 'id' | 'organizationId'>) {
    const integration = await this._integrationService.getIntegrationById(
      integrationRef.organizationId,
      integrationRef.id
    );
    if (!integration) return false;

    const refreshed = await this._channelEgressService.run(integration, () =>
      this._refreshIntegrationService.refresh(integration)
    );
    return Boolean(refreshed && refreshed.accessToken);
  }
}
