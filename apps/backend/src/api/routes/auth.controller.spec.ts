import { BadRequestException } from '@nestjs/common';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';

import { AuthController } from './auth.controller';
import { AuthService } from '@postmill-ai/backend/services/auth/auth.service';
import { AuthService as AuthChecker } from '@postmill-ai/helpers/auth/auth.service';
import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';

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

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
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
        { cookies: { org: 'expired-invite' } } as any,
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
      return { controller, usersService, organizationService, notificationService };
    }

    async function submitRegister(
      controller: AuthController,
      invited: boolean
    ) {
      const res = mockResponse();
      await controller.register(
        { cookies: invited ? { org: 'valid-invite' } : {} } as any,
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

        // The link needs a backing session so activation can issue a bound JWT.
        expect(pending.usersService.createSession).toHaveBeenCalled();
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
        { cookies: { org: 'expired-invite' } } as any,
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

  describe('POST /oauth/:provider/exists', () => {
    it('forwards code, redirect_uri and the callback state to AuthService.checkExists', async () => {
      const { controller, authService } = makeController({
        authService: {
          checkExists: vi.fn().mockResolvedValue({ token: 'provider-token' }),
        } as any,
      });
      const res = mockResponse();

      await controller.oauthExists(
        'code-1',
        'https://app.example.com/integrations/social/x',
        'login.nonce-123',
        'X',
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.checkExists).toHaveBeenCalledWith(
        'X',
        'code-1',
        'https://app.example.com/integrations/social/x',
        'login.nonce-123'
      );
      expect(res.json).toHaveBeenCalledWith({ token: 'provider-token', emailRequired: undefined });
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
        controller.oauthExists('expired-code', '', undefined, 'GOOGLE', res, '1.2.3.4', 'agent')
      ).rejects.toBeInstanceOf(BadRequestException);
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
        rotateSessionToken: vi.fn().mockResolvedValue(undefined),
        getUserById: vi.fn().mockResolvedValue({ id: 'u1', email: 'a@b.com' }),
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
    });
  });
});
