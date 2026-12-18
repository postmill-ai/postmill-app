import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { CommsConfigService } from '@postmill-ai/nestjs-libraries/comms/comms-config.service';
import { CommsLinkService } from '@postmill-ai/nestjs-libraries/comms/comms-link.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import {
  CreateCommsLinkDto,
  UpdateCommsLinkDto,
  UpsertCommsConfigDto,
} from '@postmill-ai/nestjs-libraries/dtos/comms/comms.dto';

@ApiTags('Comms Settings')
@Controller('/settings/comms')
export class CommsSettingsController {
  constructor(
    private _configService: CommsConfigService,
    private _linkService: CommsLinkService,
    private _organizationService: OrganizationService,
    private _rolesService: RolesService,
  ) {}

  @Get('/config')
  @RequirePermission('settings', 'read')
  async getConfig(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    const canReadMembers = await this._canReadMembers(org.id, user);
    const [providers, links, team] = await Promise.all([
      this._configService.getProviders(org.id),
      this._linkService.listForOrg(org.id),
      // The member picker exposes teammate email/profile/role metadata, so it
      // follows the same members:read boundary as GET /settings/team.
      canReadMembers
        ? this._organizationService.getTeam(org.id)
        : Promise.resolve(null),
    ]);
    return {
      providers,
      links,
      members: canReadMembers
        ? (team?.users ?? []).map(
            (member: {
              disabled: boolean;
              user: {
                id: string;
                email: string;
                activated: boolean;
                profile?: {
                  name?: string | null;
                  pictureId?: string | null;
                } | null;
              };
              roleRef?: { key: string } | null;
            }) => ({
              id: member.user.id,
              email: member.user.email,
              name: member.user.profile?.name ?? undefined,
              pictureId: member.user.profile?.pictureId ?? undefined,
              roleKey: member.roleRef?.key,
              disabled: member.disabled || !member.user.activated,
            }),
          )
        : [],
    };
  }

  private async _canReadMembers(
    orgId: string,
    user: User | undefined,
  ): Promise<boolean> {
    if (user?.isSuperAdmin) {
      return true;
    }
    if (!user?.id) {
      return false;
    }
    const effective = await this._rolesService.getEffectivePermissions(
      orgId,
      user.id,
    );
    const permissions = effective?.permissions ?? [];
    return (
      permissions.includes('members:read') ||
      permissions.includes('members:manage')
    );
  }

  @Put('/config/:identifier')
  @RequirePermission('settings', 'update')
  async upsertConfig(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('identifier') identifier: string,
    @Body() body: UpsertCommsConfigDto,
  ) {
    await this._configService.upsert(org.id, identifier, body, user.id);
    return { identifier, success: true };
  }

  // Mints the per-org webhook URL before the first save (disabled placeholder
  // config underneath). Idempotent — safe for the UI to call on every render.
  @Post('/config/:identifier/webhook')
  @RequirePermission('settings', 'update')
  async mintWebhook(
    @GetOrgFromRequest() org: Organization,
    @Param('identifier') identifier: string,
  ) {
    return this._configService.ensureWebhookUrl(org.id, identifier);
  }

  @Get('/oauth/slack/url')
  @RequirePermission('settings', 'update')
  async getSlackOAuthUrl(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._configService.getSlackOAuthUrl(org.id, user.id);
  }

  @Post('/platform-connect/:identifier')
  @RequirePermission('settings', 'update')
  async platformConnect(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('identifier') identifier: string,
  ) {
    return this._configService.platformConnect(org.id, identifier, user.id);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('/config/:identifier/test')
  @RequirePermission('settings', 'update')
  async testConfig(
    @GetOrgFromRequest() org: Organization,
    @Param('identifier') identifier: string,
  ) {
    return this._configService.test(org.id, identifier);
  }

  @Delete('/config/:identifier')
  @RequirePermission('settings', 'update')
  async deleteConfig(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('identifier') identifier: string,
  ) {
    await this._configService.delete(org.id, identifier, user.id);
    return { success: true };
  }

  @Post('/links')
  @RequirePermission('settings', 'update')
  async createLink(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateCommsLinkDto,
  ) {
    // The connect code is returned ONLY here and from regenerate.
    return this._linkService.createLink(org.id, body.identifier, body.userId, {
      agentChatEnabled: body.agentChatEnabled,
      categories: { ...body.categories } as Record<string, boolean>,
    });
  }

  @Put('/links/:id')
  @RequirePermission('settings', 'update')
  async updateLink(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateCommsLinkDto,
  ) {
    return this._linkService.updateLink(org.id, id, {
      agentChatEnabled: body.agentChatEnabled,
      ...(body.categories
        ? { categories: { ...body.categories } as Record<string, boolean> }
        : {}),
    });
  }

  @Post('/links/:id/regenerate-code')
  @RequirePermission('settings', 'update')
  async regenerateCode(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    return this._linkService.regenerateCode(org.id, id);
  }

  @Delete('/links/:id')
  @RequirePermission('settings', 'update')
  async deleteLink(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    return this._linkService.deleteLink(org.id, id);
  }
}
