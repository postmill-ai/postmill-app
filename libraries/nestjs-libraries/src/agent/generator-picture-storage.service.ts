import { Injectable } from '@nestjs/common';
import { Organization } from '@prisma/client';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { UsersService } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { effectivePlanLimits } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';
import { AiMediaService } from '@postmill-ai/nestjs-libraries/ai/governance/media.service';
import type { GeneratorPictureStorageOptions } from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';

@Injectable()
export class GeneratorPictureStorageService {
  constructor(
    private _rolesService: RolesService,
    private _usersService: UsersService,
    private _subscriptionService: SubscriptionService,
    private _aiMediaService: AiMediaService
  ) {}

  async resolve(
    org: Pick<Organization, 'id'>,
    userId?: string
  ): Promise<GeneratorPictureStorageOptions> {
    try {
      if (!userId) {
        return { storeArtifact: false, skipReason: 'media-permission' };
      }

      const user = await this._usersService.getUserById(userId);
      const effective = user?.isSuperAdmin
        ? null
        : await this._rolesService.getEffectivePermissions(org.id, userId);
      const permissions = effective?.permissions ?? [];
      if (
        !user?.isSuperAdmin &&
        !permissions.includes('media:create') &&
        !permissions.includes('media:manage')
      ) {
        return { storeArtifact: false, skipReason: 'media-permission' };
      }

      const subscription =
        await this._subscriptionService.getSubscriptionByOrganizationId(org.id);
      const { options } = effectivePlanLimits(subscription, billingEnabled());
      if (!(options.storage_gb > 0 || options.byo_storage)) {
        return { storeArtifact: false, skipReason: 'storage-plan' };
      }

      return (await this._aiMediaService.hasHostedStorageHeadroom(org.id))
        ? { storeArtifact: true }
        : { storeArtifact: false, skipReason: 'storage-quota' };
    } catch {
      return { storeArtifact: false, skipReason: 'storage-unavailable' };
    }
  }
}
