import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export const GetUserFromRequest = createParamDecorator(
  (data: unknown, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest();
    return request.user;
  }
);

/**
 * Returns the authenticated account behind the request (the JWT subject).
 * Unlike `GetUserFromRequest`, this stays the administrator during super-admin
 * impersonation, so account-scoped actions (sessions, logout) never operate on
 * the impersonated user.
 */
export const GetActorFromRequest = createParamDecorator(
  (data: unknown, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest();
    return request.actorUser ?? request.user;
  }
);
