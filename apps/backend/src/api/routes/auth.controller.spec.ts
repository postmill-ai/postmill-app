import { BadRequestException } from '@nestjs/common';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';

import { AuthController } from './auth.controller';
import { AuthService } from '@postmill-ai/backend/services/auth/auth.service';
import { AuthService as AuthChecker } from '@postmill-ai/helpers/auth/auth.service';
import { OAUTH_STATE_COOKIE } from '@postmill-ai/helpers/auth/oauth.state';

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

  describe('GET /oauth/:provider', () => {
    it('binds a browser-bound provider state with an HttpOnly SameSite=Lax cookie', async () => {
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
          sameSite: 'lax',
          path: '/',
          maxAge: 600 * 1000,
        })
      );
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
  });

  describe('POST /oauth/:provider/exists', () => {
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
        'code-1',
        'https://app.example.com/integrations/social/x',
        'login.nonce-123',
        'X',
        req,
        res,
        '1.2.3.4',
        'agent'
      );

      expect(authService.checkExists).toHaveBeenCalledWith(
        'X',
        'code-1',
        'https://app.example.com/integrations/social/x',
        'login.nonce-123',
        'login.nonce-123'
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
          'code-1',
          'https://app.example.com/integrations/social/youtube',
          'postmill:google:olderattempt-0000',
          'GOOGLE',
          req,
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
        'postmill:google:newerattempt-0000'
      );
      expect(res.clearCookie).not.toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        expect.anything()
      );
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
          'expired-code',
          '',
          undefined,
          'GOOGLE',
          { cookies: {} } as any,
          res,
          '1.2.3.4',
          'agent'
        )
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
