import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { UsersController } from './users.controller';

const createController = () => {
  const auth = {
    revokeAllSessions: vi.fn().mockResolvedValue({ count: 0 }),
    revokeSession: vi.fn().mockResolvedValue(undefined),
    getUserSessions: vi.fn().mockResolvedValue([]),
    getSessionByTokenHash: vi.fn().mockResolvedValue(null),
    getCurrentSessionId: vi.fn().mockResolvedValue('admin-session-1'),
  };
  const deletion = { deleteUser: vi.fn().mockResolvedValue(undefined) };
  const controller = new UsersController(
    {} as any,
    {} as any,
    auth as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    deletion as any,
    {} as any
  );
  return { controller, auth, deletion };
};

const mockResponse = () => {
  const response = {
    header: vi.fn(),
    cookie: vi.fn(),
    status: vi.fn(),
    send: vi.fn(),
  };
  response.header.mockReturnValue(response);
  response.cookie.mockReturnValue(response);
  response.status.mockReturnValue(response);
  response.send.mockReturnValue(response);
  return response as any;
};

const mockRequest = (
  cookies: Record<string, string> = {},
  headers: Record<string, string> = {}
) => ({ cookies, headers }) as any;

const routeArgs = (handler: string, req: any, res: any = mockResponse()) => {
  const metadata =
    Reflect.getMetadata(ROUTE_ARGS_METADATA, UsersController, handler) ?? {};
  const ctx = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as any;

  return Object.entries(metadata)
    .sort(([a], [b]) => Number(a.split(':').pop()) - Number(b.split(':').pop()))
    .map(([key, entry]: [string, any]) => {
      const type = Number(key.split(':')[0]);
      switch (type) {
        case RouteParamtypes.REQUEST:
          return req;
        case RouteParamtypes.RESPONSE:
          return res;
        case RouteParamtypes.PARAM:
          return req.params?.[entry.data];
        default:
          return entry.factory(entry.data, ctx);
      }
    });
};

describe('UsersController impersonation session isolation', () => {
  it('logs out only the administrator current session, never the impersonated user', async () => {
    const { controller, auth } = createController();
    const actor = { id: 'admin-1', isSuperAdmin: true } as any;
    const impersonated = { id: 'customer-1' } as any;
    auth.getSessionByTokenHash.mockResolvedValue({
      id: 'admin-session-1',
      userId: 'admin-1',
    });

    await controller.logout(
      actor,
      impersonated,
      mockRequest({ refresh_token: 'admin-refresh-token' }),
      mockResponse()
    );

    expect(auth.getSessionByTokenHash).toHaveBeenCalledTimes(1);
    expect(auth.revokeSession).toHaveBeenCalledWith(
      'admin-1',
      'admin-session-1'
    );
    expect(auth.revokeAllSessions).not.toHaveBeenCalledWith('customer-1');
    expect(auth.revokeSession).not.toHaveBeenCalledWith(
      'customer-1',
      expect.anything()
    );
  });

  it('falls back to the administrator sessions when the current token cannot be matched', async () => {
    const { controller, auth } = createController();
    const actor = { id: 'admin-1', isSuperAdmin: true } as any;
    const impersonated = { id: 'customer-1' } as any;

    await controller.logout(
      actor,
      impersonated,
      mockRequest({ refresh_token: 'unmatched-token' }),
      mockResponse()
    );

    expect(auth.revokeAllSessions).toHaveBeenCalledWith('admin-1');
    expect(auth.revokeAllSessions).not.toHaveBeenCalledWith('customer-1');
  });

  it('keeps all-session logout for a non-impersonated account', async () => {
    const { controller, auth } = createController();
    const user = { id: 'user-1', isSuperAdmin: false } as any;

    await controller.logout(
      user,
      user,
      mockRequest({ refresh_token: 'user-token' }),
      mockResponse()
    );

    expect(auth.revokeAllSessions).toHaveBeenCalledWith('user-1');
    expect(auth.getSessionByTokenHash).not.toHaveBeenCalled();
  });

  it('clears impersonation and auth cookies on logout', async () => {
    const { controller, auth } = createController();
    const actor = { id: 'admin-1', isSuperAdmin: true } as any;
    const impersonated = { id: 'customer-1' } as any;
    const response = mockResponse();

    await controller.logout(
      actor,
      impersonated,
      mockRequest(),
      response
    );

    expect(response.cookie).toHaveBeenCalledWith(
      'impersonate',
      '',
      expect.objectContaining({ maxAge: -1 })
    );
    expect(response.cookie).toHaveBeenCalledWith(
      'auth',
      '',
      expect.objectContaining({ maxAge: -1 })
    );
    expect(response.header).toHaveBeenCalledWith('logout', 'true');
  });

  it('resolves the actor through the route decorators, not the impersonated user', async () => {
    const { controller, auth } = createController();
    const req = {
      user: { id: 'customer-1', isSuperAdmin: true },
      actorUser: { id: 'admin-1', isSuperAdmin: true },
      cookies: { refresh_token: 'admin-refresh-token' },
      headers: { auth: 'admin-jwt' },
      params: { id: 'admin-session-2' },
    } as any;
    auth.getSessionByTokenHash.mockResolvedValue({
      id: 'admin-session-1',
      userId: 'admin-1',
    });

    await (controller.logout as any)(...routeArgs('logout', req));
    await (controller.getSessions as any)(...routeArgs('getSessions', req));
    await (controller.revokeSession as any)(
      ...routeArgs('revokeSession', req)
    );
    await (controller.revokeAllSessions as any)(
      ...routeArgs('revokeAllSessions', req)
    );

    expect(auth.revokeSession).toHaveBeenCalledWith(
      'admin-1',
      'admin-session-1'
    );
    expect(auth.getCurrentSessionId).toHaveBeenCalledWith(
      'admin-jwt',
      'admin-refresh-token'
    );
    expect(auth.getUserSessions).toHaveBeenCalledWith(
      'admin-1',
      'admin-session-1'
    );
    expect(auth.revokeSession).toHaveBeenCalledWith(
      'admin-1',
      'admin-session-2'
    );
    expect(auth.revokeAllSessions).toHaveBeenCalledWith(
      'admin-1',
      'admin-session-1'
    );

    for (const fn of [
      auth.revokeAllSessions,
      auth.revokeSession,
      auth.getUserSessions,
    ]) {
      for (const call of fn.mock.calls) {
        expect(call[0]).not.toBe('customer-1');
      }
    }
  });

  it('scopes session listing and revocation to the acting administrator', async () => {
    const { controller, auth } = createController();
    const actor = { id: 'admin-1', isSuperAdmin: true } as any;

    const req = mockRequest(
      { refresh_token: 'admin-refresh-token' },
      { auth: 'admin-jwt' }
    );

    await controller.getSessions(actor, req);
    await controller.revokeSession(actor, 'admin-session-2');
    await controller.revokeAllSessions(actor, req);

    expect(auth.getCurrentSessionId).toHaveBeenCalledWith(
      'admin-jwt',
      'admin-refresh-token'
    );
    expect(auth.getUserSessions).toHaveBeenCalledWith(
      'admin-1',
      'admin-session-1'
    );
    expect(auth.revokeSession).toHaveBeenCalledWith(
      'admin-1',
      'admin-session-2'
    );
    expect(auth.revokeAllSessions).toHaveBeenCalledWith(
      'admin-1',
      'admin-session-1'
    );
  });
});

describe('UsersController deleteMe impersonation guard', () => {
  it('resolves the actor through the route decorators and rejects deletion', async () => {
    const { controller, deletion } = createController();
    const req = {
      user: { id: 'customer-1', isSuperAdmin: true },
      actorUser: { id: 'admin-1', isSuperAdmin: true },
      params: {},
    } as any;

    await expect(
      (controller.deleteMe as any)(...routeArgs('deleteMe', req))
    ).rejects.toMatchObject({
      status: 403,
      message: 'End impersonation before deleting an account.',
    });

    expect(deletion.deleteUser).not.toHaveBeenCalled();
  });

  it('rejects account deletion while impersonating without deleting the target', async () => {
    const { controller, deletion } = createController();
    const actor = { id: 'admin-1', isSuperAdmin: true } as any;
    const impersonated = { id: 'customer-1' } as any;
    const response = mockResponse();

    await expect(
      controller.deleteMe(actor, impersonated, response)
    ).rejects.toMatchObject({
      status: 403,
      message: 'End impersonation before deleting an account.',
    });

    expect(deletion.deleteUser).not.toHaveBeenCalled();
    expect(response.cookie).not.toHaveBeenCalled();
    expect(response.header).not.toHaveBeenCalled();
  });

  it('deletes the account for a non-impersonating request', async () => {
    const { controller, deletion } = createController();
    const user = { id: 'user-1', isSuperAdmin: false } as any;
    const response = mockResponse();

    await expect(controller.deleteMe(user, user, response)).resolves.toEqual({
      success: true,
    });

    expect(deletion.deleteUser).toHaveBeenCalledWith('user-1');
    expect(response.header).toHaveBeenCalledWith('logout', 'true');
  });
});
