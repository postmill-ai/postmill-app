import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';

interface ChannelOAuthRequest {
  user?: { id?: string; isSuperAdmin?: boolean };
  org?: { id?: string };
  query?: { refresh?: string };
}

@Injectable()
export class ChannelOAuthGuard implements CanActivate {
  constructor(
    private _rolesService: RolesService,
    private _integrationService: IntegrationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ChannelOAuthRequest>();
    const userId = request.user?.id;
    const orgId = request.org?.id;
    const refresh = request.query?.refresh;
    if (!userId || !orgId) {
      throw new ForbiddenException('Not authenticated');
    }

    if (!request.user?.isSuperAdmin) {
      const action = refresh ? 'update' : 'create';
      const effective = await this._rolesService.getEffectivePermissions(orgId, userId);
      const permissions = effective?.permissions ?? [];
      if (
        !permissions.includes('channels:manage') &&
        !permissions.includes(`channels:${action}`)
      ) {
        throw new ForbiddenException('Insufficient permissions');
      }
    }

    if (
      refresh &&
      !(await this._integrationService.getIntegrationById(orgId, refresh)) &&
      !(await this._integrationService.existsByInternalId(orgId, refresh))
    ) {
      throw new BadRequestException('Invalid integration');
    }

    return true;
  }
}
