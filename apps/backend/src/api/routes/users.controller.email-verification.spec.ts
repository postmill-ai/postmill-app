import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { UsersController } from './users.controller';

const createController = (auth: any) =>
  new UsersController(
    {} as any,
    {} as any,
    auth,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );

const routeArgs = (handler: string, req: any) => {
  const metadata =
    Reflect.getMetadata(ROUTE_ARGS_METADATA, UsersController, handler) ?? {};
  const ctx = {
    switchToHttp: () => ({ getRequest: () => req }),
  } as any;

  return Object.entries(metadata)
    .sort(([a], [b]) => Number(a.split(':').pop()) - Number(b.split(':').pop()))
    .map(([key, entry]: [string, any]) => {
      const type = Number(key.split(':')[0]);
      if (type === RouteParamtypes.REQUEST) {
        return req;
      }
      return entry.factory(entry.data, ctx);
    });
};

describe('UsersController email verification', () => {
  it('requests a verification email for the acting account', async () => {
    const auth = {
      requestEmailVerification: vi
        .fn()
        .mockResolvedValue({ sent: true }),
    };
    const controller = createController(auth);

    await expect(
      controller.requestEmailVerification({
        id: 'user-1',
        email: 'jane@acme.com',
        emailVerified: false,
      } as any)
    ).resolves.toEqual({ sent: true });
    expect(auth.requestEmailVerification).toHaveBeenCalledWith({
      id: 'user-1',
      email: 'jane@acme.com',
      emailVerified: false,
    });
  });

  it('resolves the acting account through the route decorator under impersonation', async () => {
    const auth = {
      requestEmailVerification: vi
        .fn()
        .mockResolvedValue({ sent: true }),
    };
    const controller = createController(auth);
    const req = {
      user: {
        id: 'customer-1',
        email: 'customer@acme.com',
        emailVerified: false,
      },
      actorUser: {
        id: 'admin-1',
        email: 'admin@acme.com',
        emailVerified: true,
      },
    };

    await expect(
      (controller.requestEmailVerification as any)(
        ...routeArgs('requestEmailVerification', req)
      )
    ).resolves.toEqual({ sent: true });
    expect(auth.requestEmailVerification).toHaveBeenCalledWith(req.actorUser);
  });
});
