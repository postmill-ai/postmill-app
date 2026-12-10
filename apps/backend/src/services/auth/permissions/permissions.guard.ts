import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  AppAbility,
  PermissionsService,
} from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import {
  AbilityPolicy,
  CHECK_POLICIES_KEY,
} from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { Organization } from '@prisma/client';
import { Request } from 'express';
import { SubscriptionException } from './permission.exception.class';

@Injectable()
export class PoliciesGuard implements CanActivate {
  constructor(
    private _reflector: Reflector,
    private _authorizationService: PermissionsService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request: Request = context.switchToHttp().getRequest();
    if (
      request.path.indexOf('/auth') > -1 ||
      request.path.indexOf('/integrations/social-connect') > -1 ||
      request.path.indexOf('/integrations/provider') > -1 ||
      request.path.indexOf('/api/inngest') > -1
    ) {
      return true;
    }

    const policyHandlers =
      this._reflector.get<AbilityPolicy[]>(
        CHECK_POLICIES_KEY,
        context.getHandler()
      ) || [];

    if (!policyHandlers || !policyHandlers.length) {
      return true;
    }

    // Public-API integrators (API key / pos_ OAuth token) carry no entitlement
    // gate (documented API-key parity on the public routes). Entitlement
    // policies bind to dashboard cookie sessions. Stamped by
    // PublicAuthMiddleware.
    const authSource = (request as any).authSource;
    if (authSource && authSource !== 'cookie') {
      return true;
    }

     
    // @ts-expect-error
    const { org }: { org: Organization } = request;

    const refreshChannelId = typeof request.query?.refresh === 'string' ? request.query.refresh : undefined;
    const videoRenderIdempotencyKey = typeof request.body?.idempotencyKey === 'string'
      ? request.body.idempotencyKey
      : undefined;

    // The v3.8.10 RBAC migration replaced UserOrganization.role with roleId → AppRole.
    // Resolve the member's role key from the loaded roleRef (preferred) or the legacy
    // users[0].users.role shape used by PublicAuthMiddleware.
    const membership = (org as any).users?.[0];
    const roleKey =
      membership?.roleRef?.key ??
      membership?.users?.role ??
      membership?.role ??
      'member';
    const ability = await this._authorizationService.check(
      org.id,
      org.createdAt,
      roleKey,
      policyHandlers,
      refreshChannelId,
      videoRenderIdempotencyKey
    );

    const item = policyHandlers.find(
      (handler) => !this.execPolicyHandler(handler, ability)
    );

    if (item) {
      throw new SubscriptionException({
        section: item[1],
        action: item[0],
      });
    }

    return true;
  }

  private execPolicyHandler(handler: AbilityPolicy, ability: AppAbility) {
    return ability.can(handler[0], handler[1]);
  }
}
