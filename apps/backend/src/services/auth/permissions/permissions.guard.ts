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
import {
  AuthorizationActions,
  SubscriptionException,
} from './permission.exception.class';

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

    // Public-API integrators (API key / pos_ OAuth token) keep the documented
    // analytics READ parity: entitlement policies on read-only handlers are
    // waived. Mutations must never skip the billing gate — POST
    // /public/v1/posts still has to enforce its API + POSTS_PER_MONTH
    // policies. Stamped by PublicAuthMiddleware.
    const authSource = (request as any).authSource;
    const isIntegrator = !!authSource && authSource !== 'cookie';
    const readOnlyPolicies = policyHandlers.every(
      ([action]) => action === AuthorizationActions.Read
    );
    if (isIntegrator && readOnlyPolicies) {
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
