import {
  BadRequestException,
  ForbiddenException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import jwt from 'jsonwebtoken';
import dayjs from 'dayjs';

import { AuthController } from './auth.controller';
import { AuthService } from '@postmill-ai/backend/services/auth/auth.service';
import { AuthProviderManager } from '@postmill-ai/backend/services/auth/providers/auth-provider.manager';
import { EmailService } from '@postmill-ai/nestjs-libraries/services/email.service';
import walletProviderModules from '@postmill-ai/provider-wallet';
import { AuthService as AuthChecker } from '@postmill-ai/helpers/auth/auth.service';
import { OAUTH_STATE_COOKIE } from '@postmill-ai/helpers/auth/oauth.state';
import { RefreshTokenDto } from '@postmill-ai/nestjs-libraries/dtos/auth/refresh-token.dto';
import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';
import { Provider } from '@prisma/client';

// ---------------------------------------------------------------------------
// F1 — Auth/OAuth behavioural tests.
//
// Covers the four behaviours the plan calls out:
//   1. register respects DISABLE_REGISTRATION (real AuthService.canRegister logic);
//   2. login success + failure (controller dispatch + cookie/headers);
//   3. JWT verification pins HS256 — an alg-none / HS512 token is rejected;
//   4. refresh-token rotation reuse -> the live session is revoked.
//
// Prisma/Redis/services are mocked; nothing touches the network or a DB.
// ---------------------------------------------------------------------------

function mockResponse() {
  const res: any = {};
  res.cookie = vi.fn().mockReturnValue(res);
  res.clearCookie = vi.fn().mockReturnValue(res);
  res.header = vi.fn().mockReturnValue(res);
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  res.send = vi.fn().mockReturnValue(res);
  res.redirect = vi.fn().mockReturnValue(res);
  return res;
}

function makeController(overrides: {
  authService?: Partial<AuthService>;
  emailService?: any;
  authProviderManager?: any;
} = {}) {
  const authService = {
    getOrgFromCookie: vi.fn().mockReturnValue(false),
    routeAuth: vi.fn(),
    checkExists: vi.fn(),
    storeNativeOAuthPkce: vi.fn().mockResolvedValue(undefined),
    refreshAccessToken: vi.fn(),
    createSession: vi.fn(),
    resendActivationEmail: vi.fn().mockResolvedValue(true),
    ...overrides.authService,
  } as unknown as AuthService;

  const emailService = {
    hasProvider: vi.fn().mockReturnValue(false),
    ...overrides.emailService,
  };

  const authProviderManager = {
    getProviders: vi.fn().mockResolvedValue({ providers: [] }),
    ...overrides.authProviderManager,
  };

  const controller = new AuthController(
    authService,
    emailService as any,
    authProviderManager as any
  );

  return { controller, authService, emailService, authProviderManager };
}

function makeRealInviteController(hasEmailProvider: boolean) {
  const usersService = {
    getUserByEmail: vi.fn().mockResolvedValue(null),
    updateUserAvatar: vi.fn().mockResolvedValue(undefined),
    createSession: vi.fn().mockResolvedValue({ id: 'session-1' }),
  };
  const organizationService = {
    getCount: vi.fn().mockResolvedValue(1),
    createOrgAndUser: vi.fn(),
    createInvitedUser: vi.fn().mockResolvedValue({
      user: { id: 'user-9', email: 'invitee@example.com' },
      membership: { id: 'uo-9', organizationId: 'org-9' },
    }),
    addUserToOrg: vi.fn(),
  };
  const notificationService = { sendEmail: vi.fn().mockResolvedValue(undefined) };
  const authService = new AuthService(
    usersService as any,
    organizationService as any,
    notificationService as any,
    {} as any
  );
  const emailService = { hasProvider: vi.fn().mockReturnValue(hasEmailProvider) };
  const controller = new AuthController(
    authService,
    emailService as any,
    {} as any
  );

  return { controller, organizationService, usersService, notificationService, emailService };
}

function signInvite(payload: Record<string, unknown> = {}) {
  return AuthChecker.signJWT({
    email: 'invitee@example.com',
    role: 'USER',
    orgId: 'org-9',
    id: 'invite-1',
    roleId: 'role-member',
    timeLimit: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...payload,
  });
}

function makeInviteBody() {
  return Object.assign(new CreateOrgUserDto(), {
    email: 'invitee@example.com',
    password: 'password123',
    provider: Provider.LOCAL,
    company: 'Acme',
    name: 'Invitee',
  });
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.FRONTEND_URL = 'https://app.example.com';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('AuthController — F1 behavioural tests', () => {
  describe('register respects DISABLE_REGISTRATION', () => {
    // canRegister is the real unit implementing DISABLE_REGISTRATION; exercise it directly
    // with a mocked OrganizationService so the env-var contract is asserted on real code.
    function makeAuthService(orgCount: number) {
      const organizationService = {
        getCount: vi.fn().mockResolvedValue(orgCount),
      };
      const service = new AuthService(
        {} as any,
        organizationService as any,
        {} as any,
        {} as any
      );
      return { service, organizationService };
    }

    it('allows registration when DISABLE_REGISTRATION is unset', async () => {
      delete process.env.DISABLE_REGISTRATION;
      const { service } = makeAuthService(5);
      await expect(service.canRegister('LOCAL')).resolves.toBe(true);
    });

    it('blocks LOCAL registration when DISABLE_REGISTRATION=true and an org already exists', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      const { service, organizationService } = makeAuthService(1);
      await expect(service.canRegister('LOCAL')).resolves.toBe(false);
      expect(organizationService.getCount).toHaveBeenCalled();
    });

    it('still allows the very first org (bootstrap) when DISABLE_REGISTRATION=true', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      const { service } = makeAuthService(0);
      await expect(service.canRegister('LOCAL')).resolves.toBe(true);
    });

    it('always allows GENERIC (SSO) registration regardless of DISABLE_REGISTRATION', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      const { service } = makeAuthService(10);
      await expect(service.canRegister('GENERIC')).resolves.toBe(true);
    });

    it('controller register returns 400 (no auth cookie) when registration is disabled', async () => {
      const { controller, authService } = makeController({
        authService: {
          routeAuth: vi.fn().mockRejectedValue(new Error('Registration is disabled')),
        } as any,
      });
      const res = mockResponse();

      await controller.register(
        { cookies: {} } as any,
        { provider: 'LOCAL', email: 'a@b.com' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: 'Registration failed' });
      expect(res.cookie).not.toHaveBeenCalledWith('auth', expect.anything(), expect.anything());
    });

    it('rejects an invalid invite without attempting registration', async () => {
      const { controller, authService } = makeController();
      const res = mockResponse();

      await controller.register(
        {
          cookies: { org: 'expired-invite' },
          headers: { origin: 'https://app.example.com' },
        } as any,
        { provider: 'LOCAL', email: 'a@b.com' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: 'Invitation is invalid or expired' });
      expect(res.clearCookie).toHaveBeenCalledWith('org', expect.objectContaining({ path: '/' }));
      expect(authService.routeAuth).not.toHaveBeenCalled();
    });

    it('rejects a cross-site form POST before consuming an invite', async () => {
      const { controller, authService } = makeController({
        authService: {
          getOrgFromCookie: vi.fn().mockReturnValue({
            id: 'invite-1',
            orgId: 'org-1',
            role: 'USER',
          }),
          routeAuth: vi.fn().mockResolvedValue({
            jwt: 'jwt-token',
            refreshToken: 'refresh-token',
            addedOrg: false,
          }),
        } as any,
      });
      const res = mockResponse();

      await expect(
        controller.register(
          {
            method: 'POST',
            cookies: { org: 'pending-invite' },
            headers: {
              origin: 'https://attacker.example',
              'content-type': 'application/x-www-form-urlencoded',
            },
          } as any,
          { provider: 'LOCAL', email: 'attacker@example.com' } as any,
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(authService.getOrgFromCookie).not.toHaveBeenCalled();
      expect(authService.routeAuth).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('accepts a same-origin Referer when Origin is absent', async () => {
      const { controller } = makeController();
      const res = mockResponse();

      await controller.register(
        {
          cookies: { org: 'expired-invite' },
          headers: { referer: 'https://app.example.com/auth/register' },
        } as any,
        { provider: 'LOCAL', email: 'a@b.com' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Invitation is invalid or expired',
      });
    });

    it('requires activation when the complete mail path is available', async () => {
      const { controller, authService } = makeController({
        authService: {
          routeAuth: vi.fn().mockResolvedValue({
            jwt: 'jwt-token',
            refreshToken: 'refresh-token',
            addedOrg: false,
          }),
        } as any,
        emailService: { hasProvider: vi.fn().mockReturnValue(true) },
      });
      const res = mockResponse();

      await controller.register(
        { cookies: {} } as any,
        { provider: 'LOCAL', email: 'a@b.com' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.routeAuth).toHaveBeenCalled();
      expect(res.header).toHaveBeenCalledWith('activate', 'true');
      expect(res.json).toHaveBeenCalledWith({ activate: true });
      expect(res.cookie).not.toHaveBeenCalledWith('auth', expect.anything(), expect.anything());
    });

    it('logs the user in when the mail path is unavailable', async () => {
      const { controller } = makeController({
        authService: {
          routeAuth: vi.fn().mockResolvedValue({
            jwt: 'jwt-token',
            refreshToken: 'refresh-token',
            addedOrg: false,
          }),
        } as any,
        emailService: { hasProvider: vi.fn().mockReturnValue(false) },
      });
      const res = mockResponse();

      await controller.register(
        { cookies: {} } as any,
        { provider: 'LOCAL', email: 'a@b.com' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.header).not.toHaveBeenCalledWith('activate', 'true');
      expect(res.cookie).toHaveBeenCalledWith('auth', 'jwt-token', expect.any(Object));
      expect(res.cookie).toHaveBeenCalledWith('refresh_token', 'refresh-token', expect.any(Object));
      expect(res.json).toHaveBeenCalledWith({ register: true });
    });

    it('rejects a cross-site urlencoded registration before creating an account', async () => {
      const { controller, authService } = makeController();
      const res = mockResponse();

      await expect(
        controller.register(
          {
            cookies: {},
            headers: {
              origin: 'https://attacker.example',
              'content-type': 'application/x-www-form-urlencoded',
            },
          } as any,
          { provider: 'LOCAL', email: 'victim@example.com' } as any,
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(authService.routeAuth).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('accepts a same-origin JSON registration (native-auth proxy shape)', async () => {
      const { controller, authService } = makeController({
        authService: {
          routeAuth: vi.fn().mockResolvedValue({
            jwt: 'jwt-token',
            refreshToken: 'refresh-token',
            addedOrg: false,
          }),
        } as any,
      });
      const res = mockResponse();

      await controller.register(
        {
          cookies: {},
          headers: {
            origin: 'https://app.example.com',
            'content-type': 'application/json',
          },
        } as any,
        { provider: 'LOCAL', email: 'a@b.com', password: 'pw' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.routeAuth).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.cookie).toHaveBeenCalledWith('auth', 'jwt-token', expect.any(Object));
    });

    it('returns an actionable invited-registration refusal as JSON, never HTML', async () => {
      const message = '<img src=x onerror=alert(1)> The organization has no available seats';
      const { controller } = makeController({
        authService: {
          routeAuth: vi.fn().mockRejectedValue(new BadRequestException(message)),
        } as any,
      });
      const res = mockResponse();

      await controller.register(
        { cookies: {} } as any,
        { provider: 'LOCAL', email: 'a@b.com' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message });
      expect(res.send).not.toHaveBeenCalled();
    });

    describe('register with a valid invite joins the inviting org and never creates one', () => {
      it('with an email provider returns activate:true and no showorg cookie', async () => {
        const { controller, organizationService } = makeRealInviteController(true);
        const res = mockResponse();

        await controller.register(
          {
            cookies: { org: signInvite() },
            headers: { origin: 'https://app.example.com' },
          } as any,
          makeInviteBody(),
          res,
          '1.2.3.4',
          'agent'
        );

        expect(organizationService.createInvitedUser).toHaveBeenCalledWith(
          expect.objectContaining({ email: 'invitee@example.com' }),
          '1.2.3.4',
          'agent',
          expect.objectContaining({
            orgId: 'org-9',
            id: 'invite-1',
            role: 'USER',
            roleId: 'role-member',
          })
        );
        expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ activate: true });
        expect(res.cookie).not.toHaveBeenCalledWith(
          'showorg',
          expect.anything(),
          expect.anything()
        );
        expect(res.cookie).not.toHaveBeenCalledWith(
          'auth',
          expect.anything(),
          expect.anything()
        );
      });

      it('without an email provider joins, sets showorg and never creates a personal org', async () => {
        const { controller, organizationService } = makeRealInviteController(false);
        const res = mockResponse();

        await controller.register(
          {
            cookies: { org: signInvite() },
            headers: { origin: 'https://app.example.com' },
          } as any,
          makeInviteBody(),
          res,
          '1.2.3.4',
          'agent'
        );

        expect(organizationService.createInvitedUser).toHaveBeenCalled();
        expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
        expect(res.cookie).toHaveBeenCalledWith(
          'showorg',
          'org-9',
          expect.objectContaining({ httpOnly: true })
        );
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ register: true });
      });
    });

    function makeRegisterController(opts: {
      existing: boolean;
      invited: boolean;
      emailConfigured: boolean;
      activated?: boolean;
    }) {
      const invite = {
        orgId: 'org-9',
        role: 'USER' as const,
        id: 'invite-1',
        roleId: 'role-member',
      };
      const usersService = {
        getUserByEmail: vi.fn().mockResolvedValue(
          opts.existing
            ? {
                id: 'user-1',
                email: 'a@b.com',
                activated: opts.activated ?? true,
              }
            : null
        ),
        updateUserAvatar: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue({ id: 'session-1' }),
        getUserSessions: vi.fn().mockResolvedValue([]),
      };
      const organizationService = {
        getCount: vi.fn().mockResolvedValue(1),
        createOrgAndUser: vi.fn().mockResolvedValue({
          id: 'org-1',
          users: [{ user: { id: 'user-1', email: 'a@b.com' } }],
        }),
        createInvitedUser: vi.fn().mockResolvedValue({
          user: { id: 'user-1', email: 'a@b.com' },
          membership: { id: 'membership-1', organizationId: 'org-9' },
        }),
        assertInviteUsable: vi.fn().mockResolvedValue(undefined),
        addUserToOrg: vi.fn().mockResolvedValue(undefined),
      };
      const notificationService = {
        sendEmail: vi.fn().mockResolvedValue(undefined),
        hasEmailProvider: vi.fn().mockReturnValue(opts.emailConfigured),
      };
      const service = new AuthService(
        usersService as any,
        organizationService as any,
        notificationService as any,
        {} as any
      );
      if (opts.invited) {
        vi.spyOn(service, 'getOrgFromCookie').mockReturnValue(invite);
      }
      const controller = new AuthController(
        service,
        { hasProvider: vi.fn().mockReturnValue(opts.emailConfigured) } as any,
        { getProviders: vi.fn() } as any
      );
      return { controller, service, usersService, organizationService, notificationService };
    }

    async function submitRegister(
      controller: AuthController,
      invited: boolean
    ) {
      const res = mockResponse();
      await controller.register(
        {
          cookies: invited ? { org: 'valid-invite' } : {},
          headers: { origin: process.env.FRONTEND_URL },
        } as any,
        Object.assign(new CreateOrgUserDto(), {
          provider: 'LOCAL',
          email: 'a@b.com',
          password: 'password123',
          company: 'Acme',
        }),
        res,
        '1.2.3.4',
        'agent'
      );
      return res;
    }

    it.each([[false], [true]])(
      'returns the same registration response for new and existing LOCAL emails (invite: %s)',
      async (invited) => {
        process.env.FRONTEND_URL = 'https://app.example.com';
        process.env.JWT_SECRET = 'registration-controller-test-secret';
        const fresh = makeRegisterController({
          existing: false,
          invited,
          emailConfigured: true,
        });
        const existing = makeRegisterController({
          existing: true,
          invited,
          emailConfigured: true,
        });

        const freshRes = await submitRegister(fresh.controller, invited);
        const existingRes = await submitRegister(existing.controller, invited);

        for (const res of [freshRes, existingRes]) {
          expect(res.status).toHaveBeenCalledWith(200);
          expect(res.json).toHaveBeenCalledWith({ activate: true });
          expect(res.header).toHaveBeenCalledWith('activate', 'true');
          expect(res.cookie).not.toHaveBeenCalledWith(
            'auth',
            expect.anything(),
            expect.anything()
          );
        }
        expect(fresh.usersService.createSession).toHaveBeenCalled();
        expect(existing.usersService.createSession).not.toHaveBeenCalled();
        expect(existing.notificationService.sendEmail).toHaveBeenCalledWith(
          'a@b.com',
          'You already have a Postmill account',
          expect.stringContaining(
            invited
              ? 'https://app.example.com/?org=valid-invite'
              : 'https://app.example.com/auth/login'
          )
        );
        expect(existing.notificationService.sendEmail).not.toHaveBeenCalledWith(
          'a@b.com',
          'You already have a Postmill account',
          expect.stringContaining('/auth/activate/')
        );
      }
    );

    it.each([[false], [true]])(
      'gives a pending existing LOCAL email the new account response and an activation link (invite: %s)',
      async (invited) => {
        process.env.FRONTEND_URL = 'https://app.example.com';
        process.env.JWT_SECRET = 'registration-controller-test-secret';
        const fresh = makeRegisterController({
          existing: false,
          invited,
          emailConfigured: true,
        });
        const pending = makeRegisterController({
          existing: true,
          invited,
          emailConfigured: true,
          activated: false,
        });

        const freshRes = await submitRegister(fresh.controller, invited);
        const pendingRes = await submitRegister(pending.controller, invited);

        for (const res of [freshRes, pendingRes]) {
          expect(res.status).toHaveBeenCalledWith(200);
          expect(res.json).toHaveBeenCalledWith({ activate: true });
          expect(res.header).toHaveBeenCalledWith('activate', 'true');
          expect(res.cookie).not.toHaveBeenCalledWith(
            'auth',
            expect.anything(),
            expect.anything()
          );
        }

        // Register must never create a session for a pending account.
        expect(pending.usersService.createSession).not.toHaveBeenCalled();
        const notice = pending.notificationService.sendEmail.mock.calls[0][2];
        expect(notice).toContain('https://app.example.com/auth/activate/');
        expect(notice).toContain('https://app.example.com/auth/forgot');
      }
    );

    it.each([[false], [true]])(
      'keeps the explicit error for an existing LOCAL email without an email provider (invite: %s)',
      async (invited) => {
        process.env.FRONTEND_URL = 'https://app.example.com';
        process.env.JWT_SECRET = 'registration-controller-test-secret';
        const fresh = makeRegisterController({
          existing: false,
          invited,
          emailConfigured: false,
        });
        const existing = makeRegisterController({
          existing: true,
          invited,
          emailConfigured: false,
        });

        const freshRes = await submitRegister(fresh.controller, invited);
        expect(freshRes.status).toHaveBeenCalledWith(200);
        expect(freshRes.json).toHaveBeenCalledWith({ register: true });
        expect(freshRes.cookie).toHaveBeenCalledWith(
          'auth',
          expect.any(String),
          expect.any(Object)
        );

        const existingRes = await submitRegister(existing.controller, invited);
        expect(existingRes.status).toHaveBeenCalledWith(400);
        expect(existingRes.json).toHaveBeenCalledWith({
          message: 'Registration failed',
        });
        expect(existingRes.cookie).not.toHaveBeenCalledWith(
          'auth',
          expect.anything(),
          expect.anything()
        );
        expect(existing.notificationService.sendEmail).not.toHaveBeenCalled();
        expect(existing.usersService.createSession).not.toHaveBeenCalled();
      }
    );

    it('gives an existing email the same invite error a new email gets', async () => {
      process.env.FRONTEND_URL = 'https://app.example.com';
      process.env.JWT_SECRET = 'registration-controller-test-secret';
      const fresh = makeRegisterController({
        existing: false,
        invited: true,
        emailConfigured: true,
      });
      fresh.organizationService.createInvitedUser.mockRejectedValue(
        new BadRequestException('Invitation has already been used')
      );
      const existing = makeRegisterController({
        existing: true,
        invited: true,
        emailConfigured: true,
      });
      existing.organizationService.assertInviteUsable.mockRejectedValue(
        new BadRequestException('Invitation has already been used')
      );

      const freshRes = await submitRegister(fresh.controller, true);
      const existingRes = await submitRegister(existing.controller, true);

      for (const res of [freshRes, existingRes]) {
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          message: 'Invitation has already been used',
        });
      }
    });
    it.each([[true], [false]])(
      'register with a valid invite joins the inviting org and never creates one (email configured: %s)',
      async (emailConfigured) => {
        process.env.FRONTEND_URL = 'https://app.example.com';
        process.env.JWT_SECRET = 'registration-controller-test-secret';
        const { controller, organizationService } = makeRegisterController({
          existing: false,
          invited: true,
          emailConfigured,
        });

        const res = await submitRegister(controller, true);

        expect(organizationService.createInvitedUser).toHaveBeenCalledWith(
          expect.objectContaining({ email: 'a@b.com' }),
          '1.2.3.4',
          'agent',
          expect.objectContaining({ orgId: 'org-9', id: 'invite-1' })
        );
        expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
        expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(
          emailConfigured ? { activate: true } : { register: true }
        );
        if (!emailConfigured) {
          expect(res.cookie).toHaveBeenCalledWith(
            'showorg',
            'org-9',
            expect.any(Object)
          );
        }
      }
    );

    describe('provider-aware registration validation (KAN-2311)', () => {
      const registerPipe = () =>
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        });
      const registerMetadata = { type: 'body' as const, metatype: CreateOrgUserDto };

      async function submitValidatedRegister(
        controller: AuthController,
        body: Record<string, unknown>,
        res: ReturnType<typeof mockResponse>
      ) {
        const dto = await registerPipe().transform(body, registerMetadata);
        await controller.register(
          { cookies: {}, headers: { origin: process.env.FRONTEND_URL } } as any,
          dto,
          res,
          '1.2.3.4',
          'agent'
        );
      }

      it.each([[false], [true]])(
        'rejects a LOCAL providerToken body before routeAuth or account lookup (existing: %s)',
        async (existing) => {
          process.env.FRONTEND_URL = 'https://app.example.com';
          process.env.JWT_SECRET = 'registration-controller-test-secret';
          const { controller, service, usersService, organizationService, notificationService } =
            makeRegisterController({
              existing,
              invited: false,
              emailConfigured: true,
            });
          const res = mockResponse();
          const routeAuth = vi.spyOn(service, 'routeAuth');

          await expect(
            submitValidatedRegister(
              controller,
              {
                provider: 'LOCAL',
                providerToken: 'server-issued-ticket',
                email: 'a@b.com',
                company: 'Acme',
              },
              res
            )
          ).rejects.toMatchObject({ status: 400 });

          expect(routeAuth).not.toHaveBeenCalled();
          expect(usersService.getUserByEmail).not.toHaveBeenCalled();
          expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
          expect(notificationService.sendEmail).not.toHaveBeenCalled();
          expect(res.status).not.toHaveBeenCalled();
        }
      );

      it('produces the same rejection for unknown and existing LOCAL emails with providerToken', async () => {
        process.env.FRONTEND_URL = 'https://app.example.com';
        const outcomes: unknown[] = [];
        for (const existing of [false, true]) {
          const { controller } = makeRegisterController({
            existing,
            invited: false,
            emailConfigured: true,
          });
          const res = mockResponse();
          try {
            await submitValidatedRegister(
              controller,
              {
                provider: 'LOCAL',
                providerToken: 'server-issued-ticket',
                email: 'a@b.com',
                company: 'Acme',
              },
              res
            );
          } catch (error: any) {
            outcomes.push({
              status: error.getStatus(),
              body: error.getResponse(),
            });
          }
        }

        expect(outcomes).toHaveLength(2);
        expect(outcomes[0]).toEqual(outcomes[1]);
        expect(outcomes[0]).toMatchObject({ status: 400 });
      });

      it('still accepts a normal LOCAL registration and a non-LOCAL ticket registration', async () => {
        process.env.FRONTEND_URL = 'https://app.example.com';
        const routeAuth = vi.fn().mockResolvedValue({
          jwt: 'jwt-token',
          refreshToken: 'refresh-token',
          addedOrg: false,
        });
        const { controller } = makeController({
          authService: { routeAuth } as any,
        });
        const localRes = mockResponse();
        await submitValidatedRegister(
          controller,
          {
            provider: 'LOCAL',
            providerToken: '',
            email: 'a@b.com',
            password: 'password123',
            name: 'New User',
            company: 'Acme',
          },
          localRes
        );
        expect(routeAuth).toHaveBeenCalledWith(
          'LOCAL',
          expect.any(CreateOrgUserDto),
          '1.2.3.4',
          'agent',
          false,
          undefined
        );

        const providerRes = mockResponse();
        await submitValidatedRegister(
          controller,
          {
            provider: 'GITHUB',
            providerToken: 'server-issued-ticket',
            company: 'Acme',
          },
          providerRes
        );
        expect(routeAuth).toHaveBeenCalledWith(
          'GITHUB',
          expect.any(CreateOrgUserDto),
          '1.2.3.4',
          'agent',
          false,
          undefined
        );
        expect(providerRes.status).toHaveBeenCalledWith(200);
        expect(providerRes.json).toHaveBeenCalledWith({ register: true });
      });
    });
  });

  describe('activate', () => {
    it('needs no invite cookie to activate the account', async () => {
      process.env.FRONTEND_URL = 'https://app.example.com';
      process.env.JWT_SECRET = 'registration-controller-test-secret';
      const activate = vi.fn().mockResolvedValue('activated-jwt');
      const { controller } = makeController({
        authService: { activate } as any,
      });
      const res = mockResponse();

      await controller.activate(
        { headers: {} } as any,
        {
          code: 'activation-code',
          password: 'new-password',
          repeatPassword: 'new-password',
          datafast_visitor_id: 'visitor-1',
        },
        res,
        '1.2.3.4',
        'agent'
      );

      expect(activate).toHaveBeenCalledWith(
        'activation-code',
        'new-password',
        'visitor-1',
        '1.2.3.4',
        'agent'
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ can: true });
      expect(res.cookie).toHaveBeenCalledWith(
        'auth',
        'activated-jwt',
        expect.any(Object)
      );
    });
  });

  describe('login', () => {
    it('on success sets the auth cookie + reload header and returns login:true', async () => {
      const { controller, authService } = makeController({
        authService: {
          getOrgFromCookie: vi.fn().mockReturnValue(false),
          routeAuth: vi
            .fn()
            .mockResolvedValue({ jwt: 'jwt-token', refreshToken: 'refresh-token', addedOrg: false }),
        } as any,
      });
      const res = mockResponse();

      await controller.login(
        { cookies: {} } as any,
        { provider: 'LOCAL', email: 'a@b.com', password: 'pw' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.routeAuth).toHaveBeenCalled();
      expect(res.cookie).toHaveBeenCalledWith('auth', 'jwt-token', expect.any(Object));
      expect(res.cookie).toHaveBeenCalledWith('refresh_token', 'refresh-token', expect.any(Object));
      expect(res.header).toHaveBeenCalledWith('reload', 'true');
      expect(res.json).toHaveBeenCalledWith({ login: true });
    });

    it('rejects a cross-site urlencoded login before authenticating', async () => {
      const { controller, authService } = makeController();
      const res = mockResponse();

      await expect(
        controller.login(
          {
            cookies: {},
            headers: {
              origin: 'https://attacker.example',
              'content-type': 'application/x-www-form-urlencoded',
            },
          } as any,
          { provider: 'LOCAL', email: 'victim@example.com', password: 'pw' } as any,
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(authService.routeAuth).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('accepts a same-origin JSON login (native-auth proxy shape)', async () => {
      const { controller, authService } = makeController({
        authService: {
          routeAuth: vi.fn().mockResolvedValue({
            jwt: 'jwt-token',
            refreshToken: 'refresh-token',
            addedOrg: false,
          }),
        } as any,
      });
      const res = mockResponse();

      await controller.login(
        {
          cookies: {},
          headers: {
            origin: 'https://app.example.com',
            'content-type': 'application/json',
          },
        } as any,
        { provider: 'LOCAL', email: 'a@b.com', password: 'pw' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.routeAuth).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.cookie).toHaveBeenCalledWith('auth', 'jwt-token', expect.any(Object));
    });

    it('on invalid credentials returns 400 and never sets an auth cookie', async () => {
      const { controller } = makeController({
        authService: {
          getOrgFromCookie: vi.fn().mockReturnValue(false),
          routeAuth: vi.fn().mockRejectedValue(new Error('Invalid user name or password')),
        } as any,
      });
      const res = mockResponse();

      await controller.login(
        { cookies: {} } as any,
        { provider: 'LOCAL', email: 'a@b.com', password: 'bad' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith('Invalid credentials');
      expect(res.cookie).not.toHaveBeenCalledWith('auth', expect.anything(), expect.anything());
    });

    it('preserves pending activation only after the service verifies credentials', async () => {
      const { controller } = makeController({
        authService: {
          getOrgFromCookie: vi.fn().mockReturnValue(false),
          routeAuth: vi.fn().mockRejectedValue(new Error('User is not activated')),
        } as any,
      });
      const res = mockResponse();

      await controller.login(
        { cookies: {} } as any,
        { provider: 'LOCAL', email: 'a@b.com', password: 'verified' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith('User is not activated');
      expect(res.cookie).not.toHaveBeenCalledWith('auth', expect.anything(), expect.anything());
    });

    it('rejects a deactivated provider login without setting auth or refresh cookies', async () => {
      const { controller, authService } = makeController({
        authService: {
          getOrgFromCookie: vi.fn().mockReturnValue(false),
          routeAuth: vi.fn().mockRejectedValue(new BadRequestException('User is not activated')),
        } as any,
      });
      const res = mockResponse();

      await controller.login(
        { cookies: {} } as any,
        { provider: 'GITHUB', providerToken: 'provider-token' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.cookie).not.toHaveBeenCalledWith('auth', expect.anything(), expect.anything());
      expect(res.cookie).not.toHaveBeenCalledWith(
        'refresh_token',
        expect.anything(),
        expect.anything()
      );
      expect(authService.createSession).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).not.toHaveBeenCalledWith({ login: true });
    });

    it('logs in without joining and clears an invalid invite', async () => {
      const { controller, authService } = makeController({
        authService: {
          routeAuth: vi.fn().mockResolvedValue({
            jwt: 'jwt-token',
            refreshToken: 'refresh-token',
            addedOrg: false,
          }),
        } as any,
      });
      const res = mockResponse();

      await controller.login(
        {
          cookies: { org: 'expired-invite' },
          headers: { origin: 'https://app.example.com' },
        } as any,
        { provider: 'LOCAL', email: 'a@b.com', password: 'pw' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.routeAuth).toHaveBeenCalledWith(
        'LOCAL',
        expect.objectContaining({ email: 'a@b.com' }),
        '1.2.3.4',
        'agent',
        false
      );
      expect(res.clearCookie).toHaveBeenCalledWith('org', expect.objectContaining({ path: '/' }));
      expect(res.json).toHaveBeenCalledWith({ login: true });
    });

    it('sets showorg to the inviting org when login joins it', async () => {
      const invite = {
        email: 'invitee@example.com',
        role: 'USER' as const,
        orgId: 'org-9',
        id: 'invite-1',
        roleId: 'role-member',
        timeLimit: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      };
      const { controller, authService } = makeController({
        authService: {
          getOrgFromCookie: vi.fn().mockReturnValue(invite),
          routeAuth: vi.fn().mockResolvedValue({
            jwt: 'jwt-token',
            refreshToken: 'refresh-token',
            addedOrg: { id: 'uo-1', organizationId: 'org-9' },
          }),
        } as any,
      });
      const res = mockResponse();

      await controller.login(
        {
          cookies: { org: signInvite(invite) },
          headers: { origin: 'https://app.example.com' },
        } as any,
        { provider: 'LOCAL', email: 'invitee@example.com', password: 'pw' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.routeAuth).toHaveBeenCalledWith(
        'LOCAL',
        expect.objectContaining({ email: 'invitee@example.com' }),
        '1.2.3.4',
        'agent',
        expect.objectContaining({ orgId: 'org-9', id: 'invite-1' })
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'showorg',
        'org-9',
        expect.objectContaining({ httpOnly: true })
      );
      expect(res.json).toHaveBeenCalledWith({ login: true });
    });

    it('rejects a cross-site form POST before authenticating or consuming an invite', async () => {
      const { controller, authService } = makeController({
        authService: {
          getOrgFromCookie: vi.fn().mockReturnValue({
            id: 'invite-1',
            orgId: 'org-1',
            role: 'USER',
          }),
          routeAuth: vi.fn().mockResolvedValue({
            jwt: 'jwt-token',
            refreshToken: 'refresh-token',
            addedOrg: false,
          }),
        } as any,
      });
      const res = mockResponse();

      await expect(
        controller.login(
          {
            method: 'POST',
            cookies: { org: 'pending-invite' },
            headers: {
              origin: 'https://attacker.example',
              'content-type': 'application/x-www-form-urlencoded',
            },
          } as any,
          {
            provider: 'LOCAL',
            email: 'attacker@example.com',
            password: 'attacker-password',
          } as any,
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(authService.getOrgFromCookie).not.toHaveBeenCalled();
      expect(authService.routeAuth).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('fails closed when an invited login has neither Origin nor Referer', async () => {
      const { controller, authService } = makeController();
      const res = mockResponse();

      await expect(
        controller.login(
          { cookies: { org: 'pending-invite' }, headers: {} } as any,
          {
            provider: 'LOCAL',
            email: 'attacker@example.com',
            password: 'attacker-password',
          } as any,
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(authService.routeAuth).not.toHaveBeenCalled();
    });

    it.each([
      'invitation_already_used',
      'invitation_join_failed',
      'workspace_plan_requires_upgrade',
    ] as const)(
      'still logs in and returns the skipped-invite reason (%s) so the login page can explain it',
      async (inviteError) => {
        const invite = {
          id: 'invite-1',
          orgId: 'org-1',
          role: 'USER' as const,
          roleId: 'role-member',
        };
        const { controller } = makeController({
          authService: {
            getOrgFromCookie: vi.fn().mockReturnValue(invite),
            routeAuth: vi.fn().mockResolvedValue({
              jwt: 'jwt-token',
              refreshToken: 'refresh-token',
              addedOrg: false,
              inviteError,
            }),
          } as any,
        });
        const res = mockResponse();

        await controller.login(
          {
            cookies: { org: 'used-invite' },
            headers: { origin: 'https://app.example.com' },
          } as any,
          { provider: 'LOCAL', email: 'a@b.com', password: 'pw' } as any,
          res,
          '1.2.3.4',
          'agent'
        );

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.cookie).toHaveBeenCalledWith('auth', 'jwt-token', expect.any(Object));
        expect(res.clearCookie).toHaveBeenCalledWith(
          'org',
          expect.objectContaining({ path: '/' })
        );
        expect(res.json).toHaveBeenCalledWith({ login: true, inviteError });
        // No reload header: the login page must render the reason instead of
        // navigating away (which would drop the response).
        expect(res.header).not.toHaveBeenCalledWith('reload', 'true');
      }
    );
  });

  describe('POST /resend-activation', () => {
    it('returns an identical success response for unknown, pending and activated emails', async () => {
      const outcomes: Array<{ label: string; impl: ReturnType<typeof vi.fn> }> = [
        { label: 'unknown', impl: vi.fn().mockResolvedValue(true) },
        { label: 'pending', impl: vi.fn().mockResolvedValue(true) },
        { label: 'activated', impl: vi.fn().mockResolvedValue(true) },
        // A delivery failure must not become an enumeration signal either.
        { label: 'unknown (legacy reject)', impl: vi.fn().mockRejectedValue(new Error('User not found')) },
        { label: 'activated (legacy reject)', impl: vi.fn().mockRejectedValue(new Error('Account is already activated')) },
        { label: 'delivery failure', impl: vi.fn().mockRejectedValue(new Error('smtp down')) },
      ];

      const responses: unknown[] = [];
      for (const outcome of outcomes) {
        const { controller } = makeController({
          authService: { resendActivationEmail: outcome.impl } as any,
          emailService: { hasProvider: vi.fn().mockReturnValue(true) },
        });

        responses.push(await controller.resendActivation({ email: 'a@b.com' }));
        expect(outcome.impl).toHaveBeenCalledWith('a@b.com');
      }

      expect(responses).toHaveLength(outcomes.length);
      for (const response of responses) {
        expect(response).toEqual({ success: true });
      }
    });
  });

  describe('POST /verify-email', () => {
    it('returns the verification outcome for a same-origin code', async () => {
      const verifyEmail = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const { controller } = makeController({
        authService: { verifyEmail } as any,
      });

      await expect(
        controller.verifyEmail(
          { headers: { origin: 'https://app.example.com' } } as any,
          { code: 'verify-code' }
        )
      ).resolves.toEqual({ verified: true });
      await expect(
        controller.verifyEmail(
          { headers: { origin: 'https://app.example.com' } } as any,
          { code: 'bad-code' }
        )
      ).resolves.toEqual({ verified: false });
      expect(verifyEmail).toHaveBeenNthCalledWith(1, 'verify-code');
      expect(verifyEmail).toHaveBeenNthCalledWith(2, 'bad-code');
    });

    it('rejects a cross-site submission before consuming the code', async () => {
      const verifyEmail = vi.fn();
      const { controller } = makeController({
        authService: { verifyEmail } as any,
      });

      await expect(
        controller.verifyEmail(
          { headers: { origin: 'https://attacker.example' } } as any,
          { code: 'verify-code' }
        )
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(verifyEmail).not.toHaveBeenCalled();
    });
  });

  describe('POST /activate origin guard', () => {
    it('rejects a cross-site urlencoded activation before consuming the code', async () => {
      const activate = vi.fn();
      const { controller } = makeController({
        authService: { activate } as any,
      });
      const res = mockResponse();

      await expect(
        controller.activate(
          {
            headers: {
              origin: 'https://attacker.example',
              'content-type': 'application/x-www-form-urlencoded',
            },
          } as any,
          {
            code: 'activation-code',
            password: 'new-password',
            repeatPassword: 'new-password',
            datafast_visitor_id: 'visitor-1',
          } as any,
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(activate).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('rejects a form post with no browser source metadata', async () => {
      const activate = vi.fn();
      const { controller } = makeController({
        authService: { activate } as any,
      });
      const res = mockResponse();

      await expect(
        controller.activate(
          { headers: { 'content-type': 'application/x-www-form-urlencoded' } } as any,
          {
            code: 'activation-code',
            password: 'new-password',
            repeatPassword: 'new-password',
            datafast_visitor_id: 'visitor-1',
          } as any,
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(activate).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('accepts a same-origin JSON activation and sets the auth cookie', async () => {
      const activate = vi.fn().mockResolvedValue('jwt-token');
      const { controller } = makeController({
        authService: { activate } as any,
      });
      const res = mockResponse();

      await controller.activate(
        {
          headers: {
            origin: 'https://app.example.com',
            'content-type': 'application/json',
          },
        } as any,
        {
          code: 'activation-code',
          password: 'new-password',
          repeatPassword: 'new-password',
          datafast_visitor_id: 'visitor-1',
        } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(activate).toHaveBeenCalledWith(
        'activation-code',
        'new-password',
        'visitor-1',
        '1.2.3.4',
        'agent'
      );
      expect(res.cookie).toHaveBeenCalledWith('auth', 'jwt-token', expect.any(Object));
      expect(res.cookie).toHaveBeenCalledWith('csrf_token', expect.any(String), expect.any(Object));
      expect(res.header).toHaveBeenCalledWith('onboarding', 'true');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ can: true });
    });
  });


  describe('activation outcomes', () => {
    it.each([
      [null, 'invalid'],
      [false, 'already_activated'],
    ])('returns the additive reason for activation result %s', async (activation, reason) => {
      const { controller } = makeController({
        authService: { activate: vi.fn().mockResolvedValue(activation) } as any,
      });
      const res = mockResponse();

      await controller.activate(
        { headers: {} } as any,
        {
          code: 'code',
          password: 'new-password',
          repeatPassword: 'new-password',
          datafast_visitor_id: 'visitor',
        } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ can: false, reason });
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('retains the successful activation response', async () => {
      const { controller } = makeController({
        authService: { activate: vi.fn().mockResolvedValue('activation-jwt') } as any,
      });
      const res = mockResponse();

      await controller.activate(
        { headers: {} } as any,
        {
          code: 'code',
          password: 'new-password',
          repeatPassword: 'new-password',
          datafast_visitor_id: 'visitor',
        } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.cookie).toHaveBeenCalledWith('auth', 'activation-jwt', expect.any(Object));
      expect(res.header).toHaveBeenCalledWith('onboarding', 'true');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ can: true });
    });
  });

  describe('activation outcomes', () => {
    it.each([
      [null, 'invalid'],
      [false, 'already_activated'],
    ])('returns the additive reason for activation result %s', async (activation, reason) => {
      const { controller } = makeController({
        authService: { activate: vi.fn().mockResolvedValue(activation) } as any,
      });
      const res = mockResponse();

      await controller.activate(
        { headers: {} } as any,
        {
          code: 'code',
          password: 'new-password',
          repeatPassword: 'new-password',
          datafast_visitor_id: 'visitor',
        } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ can: false, reason });
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('does not reveal the already-active resend outcome', async () => {
      const { controller } = makeController({
        authService: {
          resendActivationEmail: vi.fn().mockRejectedValue(new Error('Account is already activated')),
        } as any,
        emailService: { hasProvider: vi.fn().mockReturnValue(true) },
      });

      await expect(controller.resendActivation({ email: 'a@b.com' } as any)).resolves.toEqual({
        success: true,
      });
    });

    it('returns the same success for other resend failures', async () => {
      const { controller } = makeController({
        authService: {
          resendActivationEmail: vi.fn().mockRejectedValue(new Error('User not found')),
        } as any,
        emailService: { hasProvider: vi.fn().mockReturnValue(true) },
      });

      await expect(controller.resendActivation({ email: 'a@b.com' } as any)).resolves.toEqual({
        success: true,
      });
    });
  });

  describe('resendActivation', () => {
    it('fails without an account lookup when the mail path is unavailable', async () => {
      const { controller, authService } = makeController({
        emailService: { hasProvider: vi.fn().mockReturnValue(false) },
      });

      await expect(
        controller.resendActivation({ email: 'a@b.com' } as any)
      ).resolves.toEqual({
        success: false,
        message: 'Resend activation failed',
      });
      expect(authService.resendActivationEmail).not.toHaveBeenCalled();
    });

    it('delegates to the service when the mail path is available', async () => {
      const { controller, authService } = makeController({
        emailService: { hasProvider: vi.fn().mockReturnValue(true) },
      });

      await expect(
        controller.resendActivation({ email: 'a@b.com' } as any)
      ).resolves.toEqual({ success: true });
      expect(authService.resendActivationEmail).toHaveBeenCalledWith('a@b.com');
    });
  });

  describe('resendActivation', () => {
    it('fails without an account lookup when the mail path is unavailable', async () => {
      const { controller, authService } = makeController({
        emailService: { hasProvider: vi.fn().mockReturnValue(false) },
      });

      await expect(
        controller.resendActivation({ email: 'a@b.com' } as any)
      ).resolves.toEqual({
        success: false,
        message: 'Resend activation failed',
      });
      expect(authService.resendActivationEmail).not.toHaveBeenCalled();
    });

    it('delegates to the service when the mail path is available', async () => {
      const { controller, authService } = makeController({
        emailService: { hasProvider: vi.fn().mockReturnValue(true) },
      });

      await expect(
        controller.resendActivation({ email: 'a@b.com' } as any)
      ).resolves.toEqual({ success: true });
      expect(authService.resendActivationEmail).toHaveBeenCalledWith('a@b.com');
    });
  });

  describe('GET /providers', () => {
    it('delegates provider-list composition to AuthProviderManager', async () => {
      const { controller, authProviderManager } = makeController({
        authProviderManager: {
          getProviders: vi.fn().mockResolvedValue({
            providers: [{ provider: 'LOCAL', displayName: 'Email', version: 'v1', status: 'active' }],
          }),
        },
      });

      const result = await controller.getProviders();

      expect(authProviderManager.getProviders).toHaveBeenCalled();
      expect(result).toEqual({
        providers: [{ provider: 'LOCAL', displayName: 'Email', version: 'v1', status: 'active' }],
      });
    });
  });

  describe('GET /oauth-mobile-callback', () => {
    it('forwards a single callback state to the mobile app scheme', () => {
      const { controller } = makeController();
      const res = mockResponse();

      controller.mobileCallback(
        'code-1',
        'postmill:github:abcdefghijklmnop',
        res
      );

      expect(res.redirect).toHaveBeenCalledWith(
        302,
        'postmill://auth/callback?code=code-1&state=postmill%3Agithub%3Aabcdefghijklmnop'
      );
    });

    it('rejects repeated state query parameters (?state=a&state=b) instead of coercing an array', () => {
      const { controller } = makeController();
      const res = mockResponse();

      expect(() =>
        controller.mobileCallback('code-1', ['a', 'b'] as any, res)
      ).toThrow(BadRequestException);
      expect(res.redirect).not.toHaveBeenCalled();
    });
  });

  describe('GET /oauth/:provider', () => {
    it('binds a browser-bound provider state with an HttpOnly Secure SameSite=Lax cookie', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.NOT_SECURED;
      const link =
        'https://github.com/login/oauth/authorize?client_id=id&state=postmill%3Agithub%3Aabcdefghijklmnop';
      const { controller } = makeController({
        authService: {
          oauthLink: vi.fn().mockResolvedValue(link),
        } as any,
      });
      const res = mockResponse();

      await expect(
        controller.oauthLink('GITHUB', {} as any, res)
      ).resolves.toBe(link);

      expect(res.cookie).toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        'postmill:github:abcdefghijklmnop',
        expect.objectContaining({
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          path: '/',
          maxAge: 600 * 1000,
        })
      );
    });

    it('keeps the OAuth state cookie Secure in production even when NOT_SECURED is set', async () => {
      process.env.NODE_ENV = 'production';
      process.env.NOT_SECURED = 'true';
      const link =
        'https://github.com/login/oauth/authorize?client_id=id&state=postmill%3Agithub%3Aabcdefghijklmnop';
      const { controller } = makeController({
        authService: {
          oauthLink: vi.fn().mockResolvedValue(link),
        } as any,
      });
      const res = mockResponse();

      await controller.oauthLink('GITHUB', {} as any, res);

      expect(res.cookie).toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        'postmill:github:abcdefghijklmnop',
        expect.objectContaining({
          httpOnly: true,
          secure: true,
        })
      );
    });

    it('keeps the OAuth state cookie Secure in development without NOT_SECURED', async () => {
      process.env.NODE_ENV = 'development';
      delete process.env.NOT_SECURED;
      const link =
        'https://github.com/login/oauth/authorize?client_id=id&state=postmill%3Agithub%3Aabcdefghijklmnop';
      const { controller } = makeController({
        authService: {
          oauthLink: vi.fn().mockResolvedValue(link),
        } as any,
      });
      const res = mockResponse();

      await controller.oauthLink('GITHUB', {} as any, res);

      expect(res.cookie).toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        'postmill:github:abcdefghijklmnop',
        expect.objectContaining({
          httpOnly: true,
          secure: true,
        })
      );
    });

    it('omits Secure only in development with NOT_SECURED enabled', async () => {
      process.env.NODE_ENV = 'development';
      process.env.NOT_SECURED = 'true';
      const link =
        'https://github.com/login/oauth/authorize?client_id=id&state=postmill%3Agithub%3Aabcdefghijklmnop';
      const { controller } = makeController({
        authService: {
          oauthLink: vi.fn().mockResolvedValue(link),
        } as any,
      });
      const res = mockResponse();

      await controller.oauthLink('GITHUB', {} as any, res);

      const options = res.cookie.mock.calls[0][2];
      expect(options).toEqual(
        expect.objectContaining({
          httpOnly: true,
          sameSite: 'lax',
          path: '/',
          maxAge: 600 * 1000,
        })
      );
      expect(options.secure).not.toBe(true);
    });

    it('fails closed when a browser-bound provider mints no state', async () => {
      const { controller } = makeController({
        authService: {
          oauthLink: vi.fn().mockResolvedValue('https://github.com/login/oauth/authorize'),
        } as any,
      });
      const res = mockResponse();

      await expect(
        controller.oauthLink('GITHUB', {} as any, res)
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('does not set an OAuth state cookie for non-OAuth login providers', async () => {
      const { controller } = makeController({
        authService: {
          oauthLink: vi.fn().mockResolvedValue('wallet-link'),
        } as any,
      });
      const res = mockResponse();

      await expect(
        controller.oauthLink('WALLET', {} as any, res)
      ).resolves.toBe('wallet-link');
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('stores a native PKCE challenge under the minted state', async () => {
      const link =
        'https://accounts.google.com/o/oauth2/auth?state=postmill%3Agoogle%3Aabcdefghijklmnop';
      const { controller, authService } = makeController({
        authService: {
          oauthLink: vi.fn().mockResolvedValue(link),
        } as any,
      });
      const res = mockResponse();
      const challenge = 'a'.repeat(43);

      await controller.oauthLink(
        'GOOGLE',
        {
          redirect_uri: 'https://api.example.com/auth/oauth-mobile-callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        } as any,
        res
      );

      expect(authService.storeNativeOAuthPkce).toHaveBeenCalledWith(
        'GOOGLE',
        'postmill:google:abcdefghijklmnop',
        challenge
      );
      expect(res.cookie).toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        'postmill:google:abcdefghijklmnop',
        expect.any(Object)
      );
    });

    it.each([
      [{ code_challenge: 'a'.repeat(43) }],
      [{ code_challenge: 'a'.repeat(43), code_challenge_method: 'plain' }],
      [{ code_challenge_method: 'S256' }],
    ])('rejects an incomplete or unsupported PKCE setup: %j', async (query) => {
      const link =
        'https://accounts.google.com/o/oauth2/auth?state=postmill%3Agoogle%3Aabcdefghijklmnop';
      const { controller, authService } = makeController({
        authService: {
          oauthLink: vi.fn().mockResolvedValue(link),
        } as any,
      });
      const res = mockResponse();

      await expect(
        controller.oauthLink('GOOGLE', query as any, res)
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(authService.storeNativeOAuthPkce).not.toHaveBeenCalled();
    });
  });

  describe('POST /native/v1/oauth/:provider/exists', () => {
    it('forwards the PKCE verifier for the versioned native exchange', async () => {
      const checkExists = vi.fn().mockResolvedValue({ token: 'provider-token' });
      const { controller } = makeController({
        authService: { checkExists } as any,
      });
      const res = mockResponse();
      const state = 'postmill:google:abcdefghijklmnop';
      const verifier = 'verifier-'.padEnd(64, 'a');

      await controller.oauthNativeExists(
        { cookies: {}, headers: {} } as any,
        {
          code: 'code-1',
          redirect_uri: '',
          state,
          code_verifier: verifier,
        },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(checkExists).toHaveBeenCalledWith(
        'GOOGLE',
        'code-1',
        '',
        state,
        undefined,
        false,
        '1.2.3.4',
        'agent',
        { native: true, codeVerifier: verifier }
      );
      expect(res.json).toHaveBeenCalledWith({
        token: 'provider-token',
        emailRequired: undefined,
      });
    });

    it('allows a cookieless non-browser one-time state claim when no verifier is sent', async () => {
      const checkExists = vi.fn().mockResolvedValue({ token: 'provider-token' });
      const { controller } = makeController({
        authService: { checkExists } as any,
      });
      const res = mockResponse();
      const state = 'postmill:google:abcdefghijklmnop';

      await controller.oauthNativeExists(
        { cookies: {}, headers: {} } as any,
        { code: 'code-1', redirect_uri: '', state },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(checkExists).toHaveBeenCalledWith(
        'GOOGLE',
        'code-1',
        '',
        state,
        undefined,
        false,
        '1.2.3.4',
        'agent',
        { native: true, legacyNative: true }
      );
    });

    it('requires a verifier for a browser-shaped cookieless native request', async () => {
      const checkExists = vi.fn().mockResolvedValue({ token: 'provider-token' });
      const { controller } = makeController({
        authService: { checkExists } as any,
      });
      const res = mockResponse();
      const state = 'postmill:google:abcdefghijklmnop';

      await controller.oauthNativeExists(
        {
          headers: {
            origin: 'https://app.example.com',
            'content-type': 'application/json',
          },
        } as any,
        { code: 'code-1', redirect_uri: '', state },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(checkExists).toHaveBeenCalledWith(
        'GOOGLE',
        'code-1',
        '',
        state,
        undefined,
        false,
        '1.2.3.4',
        'agent',
        { native: true }
      );
    });

    it('rejects an array code_verifier before exchanging the code', async () => {
      const checkExists = vi.fn();
      const { controller } = makeController({
        authService: { checkExists } as any,
      });
      const res = mockResponse();

      await expect(
        controller.oauthNativeExists(
          { cookies: {}, headers: {} } as any,
          {
            code: 'code-1',
            redirect_uri: '',
            state: 'postmill:google:abcdefghijklmnop',
            code_verifier: ['a', 'b'] as any,
          },
          'GOOGLE',
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(checkExists).not.toHaveBeenCalled();
    });
  });

  describe('POST /oauth/:provider/exists', () => {
    it('rejects a tampered callback with an array state before clearing cookies or exchanging the code', async () => {
      const { controller, authService } = makeController();
      const res = mockResponse();
      const req = {
        cookies: {
          [OAUTH_STATE_COOKIE]: 'postmill:google:abcdefghijklmnop',
        },
      } as any;

      await expect(
        controller.oauthExists(
          req,
          {
            code: 'code-1',
            redirect_uri: 'https://app.example.com/integrations/social/youtube',
            state: ['a', 'b'] as any,
          },
          'GOOGLE',
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(authService.checkExists).not.toHaveBeenCalled();
      expect(res.clearCookie).not.toHaveBeenCalled();
    });

    it('forwards code, redirect_uri, the callback state and the browser state cookie to AuthService.checkExists', async () => {
      const { controller, authService } = makeController({
        authService: {
          checkExists: vi.fn().mockResolvedValue({ token: 'provider-token' }),
        } as any,
      });
      const res = mockResponse();
      const req = {
        cookies: { [OAUTH_STATE_COOKIE]: 'login.nonce-123' },
      } as any;

      await controller.oauthExists(
        req,
        {
          code: 'code-1',
          redirect_uri: 'https://app.example.com/integrations/social/x',
          state: 'login.nonce-123',
        },
        'X',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.checkExists).toHaveBeenCalledWith(
        'X',
        'code-1',
        'https://app.example.com/integrations/social/x',
        'login.nonce-123',
        'login.nonce-123',
        false,
        '1.2.3.4',
        'agent'
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        expect.objectContaining({ path: '/' })
      );
      expect(res.json).toHaveBeenCalledWith({ token: 'provider-token', emailRequired: undefined });
    });

    it('does not clear another attempt’s state cookie when a callback mismatches', async () => {
      const { controller, authService } = makeController({
        authService: {
          checkExists: vi.fn().mockRejectedValue(
            new BadRequestException('Sign-in could not be completed. Please restart the sign-in and try again.')
          ),
        } as any,
      });
      const res = mockResponse();
      const req = {
        cookies: {
          [OAUTH_STATE_COOKIE]: 'postmill:google:newerattempt-0000',
        },
      } as any;

      await expect(
        controller.oauthExists(
          req,
          {
            code: 'code-1',
            redirect_uri: 'https://app.example.com/integrations/social/youtube',
            state: 'postmill:google:olderattempt-0000',
          },
          'GOOGLE',
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(authService.checkExists).toHaveBeenCalledWith(
        'GOOGLE',
        'code-1',
        'https://app.example.com/integrations/social/youtube',
        'postmill:google:olderattempt-0000',
        'postmill:google:newerattempt-0000',
        false,
        '1.2.3.4',
        'agent'
      );
      expect(res.clearCookie).not.toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        expect.anything()
      );
    });

    it('oauthExists honours a valid org cookie for an existing account', async () => {
      const usersService = {
        getUserByProvider: vi
          .fn()
          .mockResolvedValue({ id: 'user-1', email: 'invitee@example.com', activated: true }),
        createSession: vi.fn().mockResolvedValue({ id: 'session-1' }),
      };
      const organizationService = {
        addUserToOrg: vi
          .fn()
          .mockResolvedValue({ organizationId: 'org-inviting' }),
      };
      const providerManager = {
        isConfigured: vi.fn().mockResolvedValue(true),
        getProvider: vi.fn().mockReturnValue({
          getToken: vi.fn().mockResolvedValue('provider-token'),
          getUser: vi
            .fn()
            .mockResolvedValue({ id: 'google-1', email: 'invitee@example.com' }),
        }),
      };
      // Real AuthService: the cookie is verified and the join runs through the
      // same addUserToOrg arguments as the LOCAL login path.
      const service = new AuthService(
        usersService as any,
        organizationService as any,
        {} as any,
        providerManager as any
      );
      const controller = new AuthController(
        service,
        { hasProvider: vi.fn().mockReturnValue(false) } as any,
        { getProviders: vi.fn() } as any
      );
      const invite = AuthChecker.signJWT({
        email: 'invitee@example.com',
        role: 'USER',
        orgId: 'org-inviting',
        id: 'invite-1',
        timeLimit: dayjs().add(1, 'hour').format('YYYY-MM-DD HH:mm:ss'),
      });
      const res = mockResponse();

      await controller.oauthExists(
        {
          cookies: {
            org: invite,
            [OAUTH_STATE_COOKIE]: 'postmill:google:abcdefghijklmnop',
          },
          headers: { origin: 'https://app.example.com' },
        } as any,
        {
          code: 'code-1',
          redirect_uri: '',
          state: 'postmill:google:abcdefghijklmnop',
        },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(organizationService.addUserToOrg).toHaveBeenCalledWith(
        'user-1',
        'invite-1',
        'org-inviting',
        'USER',
        undefined
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'showorg',
        'org-inviting',
        expect.any(Object)
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        'org',
        expect.objectContaining({ path: '/' })
      );
      expect(res.header).toHaveBeenCalledWith('reload', 'true');
    });

    it('oauthExists still signs in when a stale invite cannot be joined', async () => {
      const usersService = {
        getUserByProvider: vi
          .fn()
          .mockResolvedValue({ id: 'user-1', email: 'invitee@example.com', activated: true }),
        createSession: vi.fn().mockResolvedValue({ id: 'session-1' }),
      };
      const organizationService = {
        addUserToOrg: vi
          .fn()
          .mockRejectedValue(
            new BadRequestException('Role not found in organization')
          ),
      };
      const providerManager = {
        isConfigured: vi.fn().mockResolvedValue(true),
        getProvider: vi.fn().mockReturnValue({
          getToken: vi.fn().mockResolvedValue('provider-token'),
          getUser: vi
            .fn()
            .mockResolvedValue({ id: 'google-1', email: 'invitee@example.com' }),
        }),
      };
      const service = new AuthService(
        usersService as any,
        organizationService as any,
        {} as any,
        providerManager as any
      );
      const controller = new AuthController(
        service,
        { hasProvider: vi.fn().mockReturnValue(false) } as any,
        { getProviders: vi.fn() } as any
      );
      const invite = AuthChecker.signJWT({
        email: 'invitee@example.com',
        role: 'USER',
        orgId: 'org-inviting',
        id: 'invite-1',
        timeLimit: dayjs().add(1, 'hour').format('YYYY-MM-DD HH:mm:ss'),
      });
      const res = mockResponse();

      await controller.oauthExists(
        {
          cookies: {
            org: invite,
            [OAUTH_STATE_COOKIE]: 'postmill:google:abcdefghijklmnop',
          },
          headers: { origin: 'https://app.example.com' },
        } as any,
        {
          code: 'code-1',
          redirect_uri: '',
          state: 'postmill:google:abcdefghijklmnop',
        },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(organizationService.addUserToOrg).toHaveBeenCalled();
      expect(res.cookie).toHaveBeenCalledWith(
        'auth',
        expect.any(String),
        expect.any(Object)
      );
      expect(res.cookie).not.toHaveBeenCalledWith(
        'showorg',
        expect.anything(),
        expect.any(Object)
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        'org',
        expect.objectContaining({ path: '/' })
      );
      expect(res.json).toHaveBeenCalledWith({ login: true });
    });

    it('rejects a cross-site OAuth exists POST before using the code or invite', async () => {
      const { controller, authService } = makeController({
        authService: {
          getOrgFromCookie: vi.fn().mockReturnValue({
            id: 'invite-1',
            orgId: 'org-1',
            role: 'USER',
          }),
          checkExists: vi.fn().mockResolvedValue({ token: 'provider-token' }),
        } as any,
      });
      const res = mockResponse();

      await expect(
        controller.oauthExists(
          {
            method: 'POST',
            cookies: { org: 'pending-invite' },
            headers: {
              origin: 'https://attacker.example',
              'content-type': 'application/x-www-form-urlencoded',
            },
          } as any,
          {
            code: 'attacker-oauth-code',
            redirect_uri: '',
          },
          'GOOGLE',
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(authService.getOrgFromCookie).not.toHaveBeenCalled();
      expect(authService.checkExists).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('oauthExists returns the skipped-invite reason without reload', async () => {
      const usersService = {
        getUserByProvider: vi
          .fn()
          .mockResolvedValue({ id: 'user-1', email: 'invitee@example.com', activated: true }),
        createSession: vi.fn().mockResolvedValue({ id: 'session-1' }),
      };
      const organizationService = {
        addUserToOrg: vi.fn().mockResolvedValue(false),
        getInviteJoinFailureReason: vi
          .fn()
          .mockResolvedValue('invitation_already_used'),
      };
      const providerManager = {
        isConfigured: vi.fn().mockResolvedValue(true),
        getProvider: vi.fn().mockReturnValue({
          getToken: vi.fn().mockResolvedValue('provider-token'),
          getUser: vi
            .fn()
            .mockResolvedValue({ id: 'google-1', email: 'invitee@example.com' }),
        }),
      };
      const service = new AuthService(
        usersService as any,
        organizationService as any,
        {} as any,
        providerManager as any
      );
      const controller = new AuthController(
        service,
        { hasProvider: vi.fn().mockReturnValue(false) } as any,
        { getProviders: vi.fn() } as any
      );
      const invite = AuthChecker.signJWT({
        email: 'invitee@example.com',
        role: 'USER',
        orgId: 'org-inviting',
        id: 'invite-1',
        timeLimit: dayjs().add(1, 'hour').format('YYYY-MM-DD HH:mm:ss'),
      });
      const res = mockResponse();

      await controller.oauthExists(
        {
          cookies: {
            org: invite,
            [OAUTH_STATE_COOKIE]: 'postmill:google:abcdefghijklmnop',
          },
          headers: { origin: 'https://app.example.com' },
        } as any,
        {
          code: 'code-1',
          redirect_uri: '',
          state: 'postmill:google:abcdefghijklmnop',
        },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      // Still signed in, but the reason must reach the callback page so it can
      // explain why the join was skipped.
      expect(res.cookie).toHaveBeenCalledWith(
        'auth',
        expect.any(String),
        expect.any(Object)
      );
      expect(res.cookie).not.toHaveBeenCalledWith(
        'showorg',
        expect.anything(),
        expect.any(Object)
      );
      expect(res.json).toHaveBeenCalledWith({
        login: true,
        inviteError: 'invitation_already_used',
      });
      expect(res.header).not.toHaveBeenCalledWith('reload', 'true');
    });

    it('forwards the legacy native migration flag for a cookieless non-browser exchange', async () => {
      const checkExists = vi.fn().mockResolvedValue({ token: 'provider-token' });
      const { controller } = makeController({
        authService: { checkExists } as any,
      });
      const res = mockResponse();
      const state = 'postmill:google:abcdefghijklmnop';

      await controller.oauthExists(
        { cookies: {}, headers: {} } as any,
        {
          code: 'code-1',
          redirect_uri: '',
          state: state,
        },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(checkExists).toHaveBeenCalledWith(
        'GOOGLE',
        'code-1',
        '',
        state,
        undefined,
        false,
        '1.2.3.4',
        'agent',
        { legacyNative: true }
      );
      expect(res.json).toHaveBeenCalledWith({
        token: 'provider-token',
        emailRequired: undefined,
      });
    });

    it('does not take the legacy native path for a browser-shaped cookieless request', async () => {
      const checkExists = vi.fn().mockResolvedValue({ token: 'provider-token' });
      const { controller } = makeController({
        authService: { checkExists } as any,
      });
      const res = mockResponse();
      const state = 'postmill:google:abcdefghijklmnop';

      await controller.oauthExists(
        {
          headers: {
            origin: 'https://app.example.com',
            'content-type': 'application/json',
          },
        } as any,
        {
          code: 'code-1',
          redirect_uri: '',
          state: state,
        },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(checkExists).toHaveBeenCalledWith(
        'GOOGLE',
        'code-1',
        '',
        state,
        undefined,
        false,
        '1.2.3.4',
        'agent'
      );
    });

    it('rejects a cross-site OAuth code exchange before calling the provider', async () => {
      const checkExists = vi.fn();
      const { controller } = makeController({
        authService: { checkExists } as any,
      });
      const res = mockResponse();

      await expect(
        controller.oauthExists(
          {
            headers: {
              origin: 'https://attacker.example',
              'content-type': 'application/x-www-form-urlencoded',
            },
          } as any,
          {
            code: 'attacker-code',
            redirect_uri: '',
          },
          'GOOGLE',
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(checkExists).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('accepts a same-origin OAuth code exchange', async () => {
      const checkExists = vi.fn().mockResolvedValue({ token: 'provider-token' });
      const { controller } = makeController({
        authService: { checkExists } as any,
      });
      const res = mockResponse();

      await controller.oauthExists(
        {
          headers: {
            origin: 'https://app.example.com',
            'content-type': 'application/json',
          },
        } as any,
        {
          code: 'code-1',
          redirect_uri: '',
        },
        'GOOGLE',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(checkExists).toHaveBeenCalledWith(
        'GOOGLE',
        'code-1',
        '',
        undefined,
        undefined,
        false,
        '1.2.3.4',
        'agent'
      );
      expect(res.json).toHaveBeenCalledWith({ token: 'provider-token', emailRequired: undefined });
    });

    it('rejects a malformed WALLET callback with a 400 and issues no cookies (KAN-1629)', async () => {
      // The ticket's trigger is this endpoint: the real wallet adapter used to
      // throw SyntaxError from getToken for a non-JSON code, which surfaced as
      // a 500. It must now fail closed as the recoverable 400.
      const providerManager = {
        isConfigured: vi.fn().mockResolvedValue(true),
        getProvider: vi.fn().mockReturnValue(
          walletProviderModules[0].create({
            extras: {
              redis: { get: vi.fn(), set: vi.fn().mockResolvedValue('OK') },
            },
          } as never)
        ),
      };
      const service = new AuthService(
        {} as any,
        {} as any,
        {} as any,
        providerManager as any
      );
      const controller = new AuthController(
        service,
        { hasProvider: vi.fn().mockReturnValue(false) } as any,
        { getProviders: vi.fn() } as any
      );
      const res = mockResponse();

      await expect(
        controller.oauthExists(
          { cookies: {} } as any,
          {
            code: '%%%',
            redirect_uri: '',
          },
          'WALLET',
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toMatchObject({
        status: 400,
        response: {
          message:
            'Sign-in could not be completed. Please restart the sign-in and try again.',
        },
      });
      expect(res.cookie).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
    });

    it('does not issue auth cookies when the provider rejects the authorization code', async () => {
      const { controller } = makeController({
        authService: {
          checkExists: vi.fn().mockRejectedValue(
            new BadRequestException('Sign-in could not be completed. Please restart the sign-in and try again.')
          ),
        },
      });
      const res = mockResponse();

      await expect(
        controller.oauthExists(
          { cookies: {} } as any,
          {
            code: 'expired-code',
            redirect_uri: '',
          },
          'GOOGLE',
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(res.cookie).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('does not issue cookies or a session for a deactivated account', async () => {
      const { controller, authService } = makeController({
        authService: {
          checkExists: vi.fn().mockRejectedValue(new BadRequestException('User is not activated')),
        } as any,
      });
      const res = mockResponse();

      await expect(
        controller.oauthExists(
          { cookies: {} } as any,
          {
            code: 'code-1',
            redirect_uri: '',
          },
          'GITHUB',
          res,
          '1.2.3.4',
          'agent'
        )
      ).rejects.toMatchObject({ message: 'User is not activated', status: 400 });
      expect(authService.createSession).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });
  });

  describe('JWT verification pins HS256', () => {
    const secret = process.env.JWT_SECRET as string;

    it('accepts a valid HS256 token', () => {
      const token = jwt.sign({ id: 'u1' }, secret); // default HS256
      const decoded: any = AuthChecker.verifyJWT(token);
      expect(decoded.id).toBe('u1');
    });

    it('rejects an alg=none (unsigned) token', () => {
      const token = jwt.sign({ id: 'u1' }, '', { algorithm: 'none' as any });
      expect(() => AuthChecker.verifyJWT(token)).toThrow();
    });

    it('rejects a token signed with a non-HS256 algorithm (HS512)', () => {
      const token = jwt.sign({ id: 'u1' }, secret, { algorithm: 'HS512' });
      expect(() => AuthChecker.verifyJWT(token)).toThrow(/algorithm/i);
    });
  });

  describe('refresh-token rotation', () => {
    function makeAuthServiceWithUsers(users: any) {
      return new AuthService(users as any, {} as any, {} as any, {} as any);
    }

    it('rotates the session token and issues a fresh JWT on a valid refresh', async () => {
      const users = {
        findSessionByTokenHash: vi
          .fn()
          .mockResolvedValue({ id: 'sess-1', userId: 'u1', tokenHash: 'old-hash', revokedAt: null, expiresAt: new Date(Date.now() + 86400000) }),
        rotateSessionToken: vi.fn().mockResolvedValue({ count: 1 }),
        extendSession: vi.fn().mockResolvedValue({ count: 1 }),
        getUserById: vi.fn().mockResolvedValue({ id: 'u1', email: 'a@b.com', activated: true }),
      };
      const service = makeAuthServiceWithUsers(users);

      const result = await service.refreshAccessToken('the-refresh-token', '1.2.3.4', 'agent');

      expect(users.rotateSessionToken).toHaveBeenCalled();
      expect(result.jwt).toBeTruthy();
      // a brand-new opaque refresh token is minted (rotation), not the same one back
      expect(result.refreshToken).not.toBe('the-refresh-token');
    });

    it('on reuse of a rotated-out token, revokes the live session and throws', async () => {
      const users = {
        findSessionByTokenHash: vi.fn().mockResolvedValue(null),
        findSessionByPreviousTokenHash: vi
          .fn()
          .mockResolvedValue({ id: 'sess-reused', userId: 'u1', revokedAt: null }),
        revokeSession: vi.fn().mockResolvedValue(undefined),
      };
      const service = makeAuthServiceWithUsers(users);

      await expect(
        service.refreshAccessToken('a-rotated-out-token', '1.2.3.4', 'agent')
      ).rejects.toThrow(/reuse/i);
      expect(users.revokeSession).toHaveBeenCalledWith('u1', 'sess-reused');
    });

    it('controller.refresh returns 401 when the service rejects (e.g. reuse detected)', async () => {
      const { controller } = makeController({
        authService: {
          refreshAccessToken: vi
            .fn()
            .mockRejectedValue(new Error('Refresh token reuse detected — session revoked')),
        } as any,
      });
      const res = mockResponse();

      await controller.refresh(
        { cookies: { refresh_token: 'x' } } as any,
        {} as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Invalid or expired refresh token' });
      // No login success: a rejected refresh must not mint auth/refresh cookies.
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('accepts an empty body under the global validation pipe (cookie-only refresh)', async () => {
      const pipe = new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      });
      const metadata = { type: 'body' as const, metatype: RefreshTokenDto };

      await expect(pipe.transform({}, metadata)).resolves.toEqual({});
      await expect(pipe.transform({ refreshToken: 'body-token' }, metadata)).resolves.toEqual({
        refreshToken: 'body-token',
      });
    });

    it('still rejects a non-string body token under the global validation pipe', async () => {
      const pipe = new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      });
      const metadata = { type: 'body' as const, metatype: RefreshTokenDto };

      await expect(pipe.transform({ refreshToken: 123 }, metadata)).rejects.toMatchObject({
        status: 400,
      });
    });

    it('rotates both credentials when only the refresh_token cookie is present', async () => {
      const { controller, authService } = makeController({
        authService: {
          refreshAccessToken: vi.fn().mockResolvedValue({
            jwt: 'new-jwt',
            refreshToken: 'new-refresh-token',
          }),
        } as any,
      });
      const res = mockResponse();

      await controller.refresh(
        { cookies: { refresh_token: 'cookie-token' } } as any,
        {} as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.refreshAccessToken).toHaveBeenCalledWith(
        'cookie-token',
        '1.2.3.4',
        'agent'
      );
      expect(res.cookie).toHaveBeenCalledWith('auth', 'new-jwt', expect.any(Object));
      expect(res.cookie).toHaveBeenCalledWith(
        'refresh_token',
        'new-refresh-token',
        expect.any(Object)
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ login: true });
    });

    it('rotates from the cookie when the request has no body at all', async () => {
      const { controller, authService } = makeController({
        authService: {
          refreshAccessToken: vi.fn().mockResolvedValue({
            jwt: 'new-jwt',
            refreshToken: 'new-refresh-token',
          }),
        } as any,
      });
      const res = mockResponse();

      await controller.refresh(
        { cookies: { refresh_token: 'cookie-token' } } as any,
        undefined as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.refreshAccessToken).toHaveBeenCalledWith(
        'cookie-token',
        '1.2.3.4',
        'agent'
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('prefers an explicitly supplied body token over the cookie', async () => {
      const { controller, authService } = makeController({
        authService: {
          refreshAccessToken: vi.fn().mockResolvedValue({
            jwt: 'new-jwt',
            refreshToken: 'new-refresh-token',
          }),
        } as any,
      });
      const res = mockResponse();

      await controller.refresh(
        { cookies: { refresh_token: 'cookie-token' } } as any,
        { refreshToken: 'body-token' } as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.refreshAccessToken).toHaveBeenCalledWith(
        'body-token',
        '1.2.3.4',
        'agent'
      );
    });

    it('rejects when neither a body token nor a refresh_token cookie is present', async () => {
      const { controller, authService } = makeController();
      const res = mockResponse();

      await controller.refresh(
        { cookies: {} } as any,
        {} as any,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.refreshAccessToken).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Invalid or expired refresh token' });
    });
  });
});

describe('AuthController mobile callback HTTP route', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const testingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: {} },
        { provide: EmailService, useValue: {} },
        { provide: AuthProviderManager, useValue: {} },
      ],
    }).compile();
    app = testingModule.createNestApplication();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects duplicated state query parameters (?state=a&state=b) with 400', async () => {
    const res = await fetch(
      `${baseUrl}/auth/oauth-mobile-callback?code=code-1&state=a&state=b`
    );

    expect(res.status).toBe(400);
  });
});
