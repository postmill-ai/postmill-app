import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as crypto from 'crypto';
import dayjs from 'dayjs';
import jwt from 'jsonwebtoken';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { Provider } from '@prisma/client';
import { BadRequestException, Logger } from '@nestjs/common';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/users/users.service', () => ({
  UsersService: class {},
}));
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({
    OrganizationService: class {},
  })
);
vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service',
  () => ({
    NotificationService: class {},
  })
);
vi.mock('@postmill-ai/nestjs-libraries/services/email.service', () => ({
  EmailService: class {},
}));
vi.mock('@postmill-ai/backend/services/auth/providers/providers.manager', () => ({
  ProvidersManager: class {},
}));

const newsletterRegister = vi.fn().mockResolvedValue(undefined);
vi.mock('@postmill-ai/nestjs-libraries/newsletter/newsletter.service', () => ({
  NewsletterService: {
    register: (...args: unknown[]) => newsletterRegister(...args),
  },
}));

const { lookupSigner } = vi.hoisted(() => ({ lookupSigner: vi.fn() }));
vi.mock('@neynar/nodejs-sdk', () => ({
  NeynarAPIClient: class {
    lookupSigner = lookupSigner;
  },
}));

const authCheckerMock = {
  signJWT: vi.fn(
    (payload: { id: string }, _expiresIn?: string) => `jwt:${payload.id}`
  ),
  signPurposeJWT: vi.fn(
    (purpose: string, payload: { id: string }, expiresIn: string) =>
      authCheckerMock.signJWT({ ...payload, purpose }, expiresIn)
  ),
  verifyJWT: vi.fn(),
  comparePassword: vi.fn(),
  hashPassword: vi.fn().mockReturnValue('hashed-password'),
};
vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: {
    signJWT: (payload: { id: string }, expiresIn?: string) =>
      expiresIn === undefined
        ? authCheckerMock.signJWT(payload)
        : authCheckerMock.signJWT(payload, expiresIn),
    signPurposeJWT: (
      purpose: string,
      payload: { id: string },
      expiresIn: string
    ) => authCheckerMock.signPurposeJWT(purpose, payload, expiresIn),
    verifyJWT: (token: string) => authCheckerMock.verifyJWT(token),
    comparePassword: (password: string, hash: string) =>
      authCheckerMock.comparePassword(password, hash),
    hashPassword: (password: string) => authCheckerMock.hashPassword(password),
  },
  AUTH_TOKEN_PURPOSE: {
    PASSWORD_RESET: 'password_reset',
    ACTIVATION: 'activation',
    EMAIL_VERIFICATION: 'email_verification',
  },
}));

import { AuthService, DUMMY_PASSWORD_HASH, issueProviderLoginTicket } from './auth.service';
import { OAuthLoginStateError } from '@postmill-ai/helpers/auth/oauth.state';
import walletProviderModules from '@postmill-ai/provider-wallet';
import { wrapcastAuthModule } from '@postmill-ai/provider-wrapcast';
import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';
import { LoginUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/login.user.dto';

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

// Mirrors AuthService.passwordFingerprint: HMAC(JWT_SECRET, current bcrypt hash).
const resetFingerprint = (passwordHash: string) =>
  crypto
    .createHmac('sha256', process.env.JWT_SECRET || '')
    .update(passwordHash)
    .digest('hex');

type PrivateAuthService = {
  handleProviderPicture(
    userId: string,
    email: string,
    pictureUrl?: string | null
  ): Promise<void>;
};

function makeRegisterBody(overrides: Partial<CreateOrgUserDto> = {}) {
  return Object.assign(new CreateOrgUserDto(), {
    email: 'new@example.com',
    password: 'password123',
    provider: Provider.LOCAL,
    company: 'Acme',
    name: 'New',
    ...overrides,
  });
}

function makeLoginBody(overrides: Partial<LoginUserDto> = {}) {
  return Object.assign(new LoginUserDto(), {
    email: 'user@example.com',
    password: 'password123',
    provider: Provider.LOCAL,
    ...overrides,
  });
}

async function providerTicket(
  provider: Provider,
  user: {
    id: string;
    email?: string;
    emailVerified?: boolean;
    name?: string | null;
    picture?: string | null;
  }
) {
  return issueProviderLoginTicket(String(provider), user);
}

const ENV_KEYS = [
  'DISABLE_REGISTRATION',
  'DISALLOW_PLUS',
  'DATAFAST_API_KEY',
  'FRONTEND_URL',
  'ADMIN_NOTIFICATIONS_EMAIL',
  'JWT_SECRET',
] as const;
const originalEnv = ENV_KEYS.map((k) => [k, process.env[k]] as const);

describe('AuthService (backend)', () => {
  let usersService: Record<string, ReturnType<typeof vi.fn>>;
  let organizationService: Record<string, ReturnType<typeof vi.fn>>;
  let notificationService: Record<string, ReturnType<typeof vi.fn>>;
  let providerInstance: Record<string, ReturnType<typeof vi.fn>>;
  let providerManager: Record<string, ReturnType<typeof vi.fn>>;
  let service: AuthService;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
    process.env.FRONTEND_URL = 'https://app.example.com';
    process.env.JWT_SECRET = 'test-jwt-secret';

    usersService = {
      createSession: vi.fn().mockResolvedValue({ id: 'session-1' }),
      getUserByEmail: vi.fn(),
      getUserByProvider: vi.fn(),
      getUserById: vi.fn(),
      updatePassword: vi.fn().mockResolvedValue({ id: 'user-1' }),
      resetPasswordWithToken: vi.fn().mockResolvedValue(true),
      activateUserWithPassword: vi.fn().mockResolvedValue(true),
      activateUser: vi.fn().mockResolvedValue(undefined),
      verifyUserEmail: vi.fn().mockResolvedValue({ id: 'user-1', emailVerified: true }),
      updateUserAvatar: vi.fn().mockResolvedValue(undefined),
      findSessionByTokenHash: vi.fn(),
      findSessionByPreviousTokenHash: vi.fn().mockResolvedValue(null),
      revokeSession: vi.fn().mockResolvedValue(undefined),
      rotateSessionToken: vi.fn().mockResolvedValue({ count: 1 }),
      extendSession: vi.fn().mockResolvedValue({ count: 1 }),
      getUserSessions: vi.fn().mockResolvedValue([]),
      getSessionById: vi.fn(),
      revokeAllSessionsExcept: vi.fn().mockResolvedValue({ count: 2 }),
      revokeAllUserSessions: vi.fn().mockResolvedValue({ count: 3 }),
    };
    organizationService = {
      getCount: vi.fn().mockResolvedValue(1),
      createOrgAndUser: vi.fn(),
      createInvitedUser: vi.fn(),
      addUserToOrg: vi.fn(),
      assertInviteUsable: vi.fn().mockResolvedValue(undefined),
      getInviteJoinFailureReason: vi.fn().mockResolvedValue(null),
    };
    notificationService = {
      sendEmail: vi.fn().mockResolvedValue(undefined),
      hasEmailProvider: vi.fn().mockReturnValue(true),
    };
    providerInstance = {
      getUser: vi.fn(),
      getToken: vi.fn(),
      generateLink: vi.fn(),
      consumeToken: vi.fn().mockResolvedValue(undefined),
      postRegistration: vi.fn().mockResolvedValue(undefined),
    };
    providerManager = {
      getProvider: vi.fn().mockReturnValue(providerInstance),
      isConfigured: vi.fn().mockResolvedValue(true),
    };

    service = new AuthService(
      usersService as never,
      organizationService as never,
      notificationService as never,
      providerManager as never
    );
  });

  afterAll(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // ── Sessions ──

  describe('createSession', () => {
    it('stores only the sha256 hash and returns the raw token with its session ID', async () => {
      const { refreshToken: raw, sessionId } = await service.createSession(
        'user-1',
        '1.2.3.4',
        'UA'
      );

      expect(raw).toMatch(/^[0-9a-f]{128}$/); // 64 random bytes, hex
      expect(sessionId).toBe('session-1');
      expect(usersService.createSession).toHaveBeenCalledTimes(1);

      const stored = usersService.createSession.mock.calls[0][0];
      expect(stored.userId).toBe('user-1');
      expect(stored.ip).toBe('1.2.3.4');
      expect(stored.userAgent).toBe('UA');
      expect(stored.tokenHash).toBe(sha256(raw));
      expect(stored.tokenHash).not.toBe(raw);
      // ~30-day expiry
      expect(dayjs(stored.expiresAt).diff(dayjs(), 'day')).toBeGreaterThanOrEqual(29);
    });

    it('generates a unique token per session', async () => {
      const a = await service.createSession('user-1', 'ip', 'ua');
      const b = await service.createSession('user-1', 'ip', 'ua');
      expect(a.refreshToken).not.toBe(b.refreshToken);
    });
  });

  describe('refreshAccessToken', () => {
    const baseSession = {
      id: 'session-1',
      userId: 'user-1',
      tokenHash: 'current-hash',
      revokedAt: null as Date | null,
      expiresAt: dayjs().add(10, 'day').toDate(),
    };

    it('rotates the token: new hash stored, new jwt + raw token returned', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue({ ...baseSession });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: true });

      const oldToken = 'a'.repeat(128);
      const result = await service.refreshAccessToken(oldToken, '5.6.7.8', 'UA2');

      expect(usersService.findSessionByTokenHash).toHaveBeenCalledWith(
        sha256(oldToken)
      );
      expect(result.jwt).toBe('jwt:user-1');
      expect(authCheckerMock.signJWT).toHaveBeenCalledWith(
        expect.objectContaining({ sid: 'session-1' })
      );
      expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
      expect(result.refreshToken).not.toBe(oldToken);

      const [userId, sessionId, newHash, prevHash, ip, ua] =
        usersService.rotateSessionToken.mock.calls[0];
      expect(userId).toBe('user-1');
      expect(sessionId).toBe('session-1');
      expect(newHash).toBe(sha256(result.refreshToken));
      expect(prevHash).toBe('current-hash');
      expect(ip).toBe('5.6.7.8');
      expect(ua).toBe('UA2');
      expect(usersService.extendSession).toHaveBeenCalledWith(
        'user-1',
        'session-1',
        expect.any(Date)
      );
      const extendedExpiry = usersService.extendSession.mock.calls[0][2];
      expect(dayjs(extendedExpiry).diff(dayjs(), 'day')).toBeGreaterThanOrEqual(29);
    });

    it('does not issue tokens when the session cannot be extended', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue({ ...baseSession });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: true });
      usersService.extendSession.mockResolvedValue({ count: 0 });

      await expect(
        service.refreshAccessToken('current-token', 'ip', 'ua')
      ).rejects.toThrow('Session is no longer active');
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('rejects the loser of a concurrent rotation without revoking the session', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue({ ...baseSession });
      usersService.rotateSessionToken.mockResolvedValue({ count: 0 });
      usersService.findSessionByPreviousTokenHash.mockResolvedValue({
        ...baseSession,
        tokenHash: 'winner-hash',
        previousTokenHash: 'current-hash',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: true });

      await expect(
        service.refreshAccessToken('a'.repeat(128), 'ip', 'ua')
      ).rejects.toThrow('Invalid refresh token');

      expect(usersService.findSessionByPreviousTokenHash).not.toHaveBeenCalled();
      expect(usersService.revokeSession).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('rejects a deactivated account without rotating or signing a jwt', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue({ ...baseSession });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });

      await expect(
        service.refreshAccessToken('deactivated-token', 'ip', 'ua')
      ).rejects.toThrow('User is not activated');

      expect(usersService.rotateSessionToken).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('rejects an unknown hash that matches no live or rotated session', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue(null);
      usersService.findSessionByPreviousTokenHash.mockResolvedValue(null);

      await expect(
        service.refreshAccessToken('stale-token', 'ip', 'ua')
      ).rejects.toThrow('Invalid refresh token');
      expect(usersService.rotateSessionToken).not.toHaveBeenCalled();
      expect(usersService.revokeSession).not.toHaveBeenCalled();
    });

    it('detects reuse of a rotated-out token: revokes the live session', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue(null);
      usersService.findSessionByPreviousTokenHash.mockResolvedValue({
        ...baseSession,
      });

      await expect(
        service.refreshAccessToken('reused-rotated-token', 'ip', 'ua')
      ).rejects.toThrow('Refresh token reuse detected — session revoked');
      expect(usersService.findSessionByPreviousTokenHash).toHaveBeenCalledWith(
        sha256('reused-rotated-token')
      );
      expect(usersService.revokeSession).toHaveBeenCalledWith(
        'user-1',
        'session-1'
      );
      expect(usersService.rotateSessionToken).not.toHaveBeenCalled();
    });

    it('does not re-revoke when the rotated-out token belongs to an already-revoked session', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue(null);
      usersService.findSessionByPreviousTokenHash.mockResolvedValue({
        ...baseSession,
        revokedAt: new Date(),
      });

      await expect(
        service.refreshAccessToken('reused-rotated-token', 'ip', 'ua')
      ).rejects.toThrow('Invalid refresh token');
      expect(usersService.revokeSession).not.toHaveBeenCalled();
    });

    it('rejects a revoked session without rotating', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue({
        ...baseSession,
        revokedAt: new Date(),
      });

      await expect(
        service.refreshAccessToken('reused-token', 'ip', 'ua')
      ).rejects.toThrow('Refresh token has been revoked');
      expect(usersService.rotateSessionToken).not.toHaveBeenCalled();
    });

    it('revokes and rejects an expired session', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue({
        ...baseSession,
        expiresAt: dayjs().subtract(1, 'minute').toDate(),
      });

      await expect(
        service.refreshAccessToken('expired-token', 'ip', 'ua')
      ).rejects.toThrow('Refresh token has expired');
      expect(usersService.revokeSession).toHaveBeenCalledWith(
        'user-1',
        'session-1'
      );
      expect(usersService.rotateSessionToken).not.toHaveBeenCalled();
    });

    it('rejects when the session user no longer exists', async () => {
      usersService.findSessionByTokenHash.mockResolvedValue({ ...baseSession });
      usersService.getUserById.mockResolvedValue(null);

      await expect(
        service.refreshAccessToken('orphan-token', 'ip', 'ua')
      ).rejects.toThrow('User not found');
      expect(usersService.rotateSessionToken).not.toHaveBeenCalled();
    });
  });

  describe('getUserSessions / getSessionByTokenHash', () => {
    it('getUserSessions delegates to UsersService', async () => {
      const sessions = [{ id: 'session-1' }];
      usersService.getUserSessions.mockResolvedValue(sessions);
      expect(await service.getUserSessions('user-1')).toEqual([
        { id: 'session-1', current: false },
      ]);
      expect(usersService.getUserSessions).toHaveBeenCalledWith('user-1');
    });

    it('flags only the session matching the current session id', async () => {
      usersService.getUserSessions.mockResolvedValue([
        { id: 'session-1' },
        { id: 'session-2' },
      ]);

      await expect(
        service.getUserSessions('user-1', 'session-2')
      ).resolves.toEqual([
        { id: 'session-1', current: false },
        { id: 'session-2', current: true },
      ]);
    });

    it('getSessionByTokenHash delegates the hash lookup', async () => {
      const session = { id: 'session-1' };
      usersService.findSessionByTokenHash.mockResolvedValue(session);
      expect(await service.getSessionByTokenHash('hash')).toBe(session);
      expect(usersService.findSessionByTokenHash).toHaveBeenCalledWith('hash');
    });
  });

  describe('revokeSession', () => {
    it('rejects when the session does not exist', async () => {
      usersService.getSessionById.mockResolvedValue(null);
      await expect(
        service.revokeSession('user-1', 'session-x')
      ).rejects.toThrow('Session not found');
      expect(usersService.revokeSession).not.toHaveBeenCalled();
    });

    it("rejects another user's session", async () => {
      usersService.getSessionById.mockResolvedValue({
        id: 'session-1',
        userId: 'someone-else',
      });
      await expect(
        service.revokeSession('user-1', 'session-1')
      ).rejects.toThrow('Session not found');
      expect(usersService.revokeSession).not.toHaveBeenCalled();
    });

    it("revokes the user's own session", async () => {
      usersService.getSessionById.mockResolvedValue({
        id: 'session-1',
        userId: 'user-1',
      });
      await service.revokeSession('user-1', 'session-1');
      expect(usersService.revokeSession).toHaveBeenCalledWith(
        'user-1',
        'session-1'
      );
    });
  });

  describe('getCurrentSessionId', () => {
    it('prefers the sid-bound token and ignores the refresh cookie', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        sid: 'session-bound',
      });
      usersService.findSessionByTokenHash.mockResolvedValue({
        id: 'cookie-session',
        userId: 'user-1',
        revokedAt: null,
      });

      await expect(
        service.getCurrentSessionId('bound-jwt', 'refresh-cookie')
      ).resolves.toBe('session-bound');
      expect(usersService.findSessionByTokenHash).not.toHaveBeenCalled();
    });

    it('falls back to the refresh-cookie session for a legacy JWT', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({ id: 'user-1' });
      usersService.findSessionByTokenHash.mockResolvedValue({
        id: 'legacy-session',
        userId: 'user-1',
        revokedAt: null,
      });

      await expect(
        service.getCurrentSessionId('legacy-jwt', 'refresh-cookie')
      ).resolves.toBe('legacy-session');
      expect(usersService.findSessionByTokenHash).toHaveBeenCalledWith(
        sha256('refresh-cookie')
      );
    });

    it("does not use another user's refresh-cookie session", async () => {
      authCheckerMock.verifyJWT.mockReturnValue({ id: 'user-1' });
      usersService.findSessionByTokenHash.mockResolvedValue({
        id: 'other-session',
        userId: 'user-2',
        revokedAt: null,
      });

      await expect(
        service.getCurrentSessionId('legacy-jwt', 'refresh-cookie')
      ).resolves.toBeUndefined();
    });

    it('does not use a revoked refresh-cookie session', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({ id: 'user-1' });
      usersService.findSessionByTokenHash.mockResolvedValue({
        id: 'revoked-session',
        userId: 'user-1',
        revokedAt: new Date(),
      });

      await expect(
        service.getCurrentSessionId('legacy-jwt', 'refresh-cookie')
      ).resolves.toBeUndefined();
    });

    it('returns undefined for a legacy JWT without a refresh cookie', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({ id: 'user-1' });

      await expect(
        service.getCurrentSessionId('legacy-jwt')
      ).resolves.toBeUndefined();
      expect(usersService.findSessionByTokenHash).not.toHaveBeenCalled();
    });

    it('returns undefined without a JWT', async () => {
      await expect(service.getCurrentSessionId()).resolves.toBeUndefined();
      expect(authCheckerMock.verifyJWT).not.toHaveBeenCalled();
    });
  });

  describe('revokeAllSessions', () => {
    it('keeps the current session when its id is provided', async () => {
      await service.revokeAllSessions('user-1', 'session-current');
      expect(usersService.revokeAllSessionsExcept).toHaveBeenCalledWith(
        'user-1',
        'session-current'
      );
      expect(usersService.revokeAllUserSessions).not.toHaveBeenCalled();
    });

    it('revokes everything when no current session id is provided', async () => {
      await service.revokeAllSessions('user-1');
      expect(usersService.revokeAllUserSessions).toHaveBeenCalledWith('user-1');
      expect(usersService.revokeAllSessionsExcept).not.toHaveBeenCalled();
    });
  });

  // ── Avatar handling ──

  describe('handleProviderPicture', () => {
    const callPrivate = (
      userId: string,
      email: string,
      pictureUrl?: string | null
    ) =>
      (service as unknown as PrivateAuthService).handleProviderPicture(
        userId,
        email,
        pictureUrl
      );

    it('prefers the provider picture when present', async () => {
      await callPrivate('user-1', 'user@example.com', 'https://pics.example.com/me.png');
      expect(usersService.updateUserAvatar).toHaveBeenCalledWith(
        'user-1',
        'https://pics.example.com/me.png'
      );
    });

    it('falls back to a Gravatar URL from the md5 of the normalized email', async () => {
      await callPrivate('user-1', '  User@Example.COM', null);

      const md5 = crypto
        .createHash('md5')
        .update('  user@example.com'.trim())
        .digest('hex');
      expect(usersService.updateUserAvatar).toHaveBeenCalledWith(
        'user-1',
        `https://www.gravatar.com/avatar/${md5}?d=404&s=200`
      );
    });

    it('sets no avatar when there is neither a picture nor an email', async () => {
      await callPrivate('user-1', '', null);
      expect(usersService.updateUserAvatar).not.toHaveBeenCalled();
    });
  });

  // ── Registration gating ──

  describe('canRegister', () => {
    it('allows registration when DISABLE_REGISTRATION is unset', async () => {
      expect(await service.canRegister(Provider.LOCAL)).toBe(true);
      expect(organizationService.getCount).not.toHaveBeenCalled();
    });

    it('always allows GENERIC (OIDC SSO) even when registration is disabled', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      expect(await service.canRegister(Provider.GENERIC)).toBe(true);
    });

    it('allows the very first registration of a fresh deployment', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(0);
      expect(await service.canRegister(Provider.LOCAL)).toBe(true);
    });

    it('blocks registration when disabled and orgs already exist', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(3);
      expect(await service.canRegister(Provider.LOCAL)).toBe(false);
    });
  });

  // ── routeAuth ──

  describe('routeAuth — LOCAL registration', () => {
    beforeEach(() => {
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-1',
        users: [{ user: { id: 'user-1', email: 'new@example.com' } }],
      });
    });

    it('creates org+user, sends the activation email, returns jwt + refresh token', async () => {
      usersService.getUserByEmail.mockResolvedValue(null);

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody({ preferredLanguage: 'de' }),
        '1.2.3.4',
        'UA'
      );

      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({ preferredLanguage: 'de' }),
        '1.2.3.4',
        'UA',
        { enforceBootstrapLimit: false }
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'new@example.com',
        'Activate your account',
        expect.stringContaining('jwt:user-1')
      );
      expect(authCheckerMock.signPurposeJWT).toHaveBeenCalledWith(
        'activation',
        expect.objectContaining({
          id: 'user-1',
          email: 'new@example.com',
          activated: false,
          sid: 'session-1',
        }),
        '7d'
      );
      expect(result.addedOrg).toBe(false);
      expect(result.jwt).toBe('jwt:user-1');
      expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
      expect(usersService.createSession).toHaveBeenCalled();
      const md5 = crypto
        .createHash('md5')
        .update('new@example.com')
        .digest('hex');
      expect(usersService.updateUserAvatar).toHaveBeenCalledWith(
        'user-1',
        `https://www.gravatar.com/avatar/${md5}?d=404&s=200`
      );
    });

    it('lowercases the email before lookup', async () => {
      usersService.getUserByEmail.mockResolvedValue(null);

      await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody({ email: 'New@Example.COM' }),
        'ip',
        'ua'
      );

      expect(usersService.getUserByEmail).toHaveBeenCalledWith('new@example.com');
    });

    it('returns a successful activated-account outcome, burns equivalent password work, and sends a notice with no activation link', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'new@example.com',
        activated: true,
      });

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody(),
        'ip',
        'ua'
      );

      expect(result.existingAccount).toBe(true);
      expect(authCheckerMock.hashPassword).toHaveBeenCalledWith('password123');
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'new@example.com',
        'You already have a Postmill account',
        expect.stringContaining('https://app.example.com/auth/login')
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'new@example.com',
        'You already have a Postmill account',
        expect.stringContaining('https://app.example.com/auth/forgot')
      );
      expect(notificationService.sendEmail).not.toHaveBeenCalledWith(
        'new@example.com',
        'You already have a Postmill account',
        expect.stringContaining('/auth/activate/')
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.createInvitedUser).not.toHaveBeenCalled();
      expect(usersService.createSession).not.toHaveBeenCalled();
    });

    it('sends a fresh, session-bound activation link to a pending existing account', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'new@example.com',
        activated: false,
      });

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody(),
        'ip',
        'ua'
      );

      expect(result).toEqual({
        addedOrg: false,
        jwt: '',
        refreshToken: '',
        existingAccount: true,
        inviteError: undefined,
      });
      expect(authCheckerMock.signPurposeJWT).toHaveBeenCalledWith(
        'activation',
        expect.objectContaining({
          id: 'user-1',
          email: 'new@example.com',
          activated: false,
        }),
        '7d'
      );
      expect(authCheckerMock.signPurposeJWT.mock.calls.at(-1)![1]).not.toHaveProperty(
        'sid'
      );
      expect(usersService.createSession).not.toHaveBeenCalled();
      const html = notificationService.sendEmail.mock.calls[0][2];
      expect(html).toContain(
        'https://app.example.com/auth/activate/jwt:user-1'
      );
      expect(html).toContain('https://app.example.com/auth/forgot');
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.createInvitedUser).not.toHaveBeenCalled();
    });

    it('reuses the newest active session for repeat pending-account notices', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'new@example.com',
        activated: false,
      });
      usersService.getUserSessions.mockResolvedValue([
        { id: 'session-reg' },
      ] as never);

      for (let i = 0; i < 3; i++) {
        await service.routeAuth(
          Provider.LOCAL,
          makeRegisterBody(),
          'ip',
          'ua'
        );
      }

      expect(usersService.createSession).not.toHaveBeenCalled();
      expect(authCheckerMock.signPurposeJWT).toHaveBeenLastCalledWith(
        'activation',
        expect.objectContaining({ id: 'user-1', sid: 'session-reg' }),
        '7d'
      );
    });

    it('keeps the explicit error for an existing email without an email provider', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'new@example.com',
      });
      notificationService.hasEmailProvider.mockReturnValue(false);

      await expect(
        service.routeAuth(Provider.LOCAL, makeRegisterBody(), 'ip', 'ua')
      ).rejects.toThrow('Email already exists');

      expect(notificationService.sendEmail).not.toHaveBeenCalled();
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(usersService.createSession).not.toHaveBeenCalled();
    });

    it('puts the invite link and a reset link in the notice for an invited existing account', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'new@example.com',
      });
      const invite = {
        orgId: 'org-9',
        role: 'USER' as const,
        id: 'invite-1',
        roleId: 'role-member',
      };

      await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody(),
        'ip',
        'ua',
        invite,
        'invite-jwt'
      );

      const html = notificationService.sendEmail.mock.calls[0][2];
      expect(html).toContain('https://app.example.com/?org=invite-jwt');
      expect(html).toContain('/auth/forgot');
      expect(html).not.toContain('/auth/login');
      expect(organizationService.createInvitedUser).not.toHaveBeenCalled();
      expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
    });

    it('rejects an existing email with the invite error a new email would get', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'new@example.com',
      });
      organizationService.assertInviteUsable.mockRejectedValue(
        new BadRequestException('Invitation has already been used')
      );
      const invite = {
        orgId: 'org-9',
        role: 'USER' as const,
        id: 'invite-1',
        roleId: 'role-member',
      };

      await expect(
        service.routeAuth(Provider.LOCAL, makeRegisterBody(), 'ip', 'ua', invite, 'invite-jwt')
      ).rejects.toThrow('Invitation has already been used');

      expect(organizationService.assertInviteUsable).toHaveBeenCalledWith(invite);
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
      expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
    });

    it('uses the same existing-account outcome during invite acceptance', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'new@example.com',
      });
      const invite = {
        orgId: 'org-9',
        role: 'USER' as const,
        id: 'invite-1',
        roleId: 'role-member',
      };

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody(),
        'ip',
        'ua',
        invite
      );

      expect(result.existingAccount).toBe(true);
      expect(organizationService.createInvitedUser).not.toHaveBeenCalled();
      expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'new@example.com',
        'You already have a Postmill account',
        expect.any(String)
      );
    });

    it.each(['new', 'existing'])(
      'does not wait for the registration email enqueue for a %s email',
      async (kind) => {
        usersService.getUserByEmail.mockResolvedValue(
          kind === 'existing'
            ? { id: 'user-1', email: 'new@example.com' }
            : null
        );
        notificationService.sendEmail.mockReturnValue(new Promise(() => {}));

        const outcome = await Promise.race([
          service.routeAuth(Provider.LOCAL, makeRegisterBody(), 'ip', 'ua'),
          new Promise<'pending'>((resolve) =>
            setTimeout(() => resolve('pending'), 50)
          ),
        ]);

        expect(outcome).not.toBe('pending');
        expect(notificationService.sendEmail).toHaveBeenCalledTimes(1);
      }
    );

    it.each(['new', 'existing'])(
      'does not reject a %s registration when email delivery fails',
      async (kind) => {
        usersService.getUserByEmail.mockResolvedValue(
          kind === 'existing'
            ? { id: 'user-1', email: 'new@example.com' }
            : null
        );
        notificationService.sendEmail.mockRejectedValue(new Error('inngest down'));

        await expect(
          service.routeAuth(Provider.LOCAL, makeRegisterBody(), 'ip', 'ua')
        ).resolves.toMatchObject({ existingAccount: kind === 'existing' });
      }
    );

    it('rejects when registration is disabled', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(2);
      usersService.getUserByEmail.mockResolvedValue(null);

      await expect(
        service.routeAuth(Provider.LOCAL, makeRegisterBody(), 'ip', 'ua')
      ).rejects.toThrow('Registration is disabled');
    });

    it('marks the empty-instance bootstrap for the repository atomic guard', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(0);
      usersService.getUserByEmail.mockResolvedValue(null);

      await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody(),
        'ip',
        'ua'
      );

      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'new@example.com' }),
        'ip',
        'ua',
        { enforceBootstrapLimit: true }
      );
    });

    it('rejects plus-addressed emails when DISALLOW_PLUS is set', async () => {
      process.env.DISALLOW_PLUS = 'true';

      await expect(
        service.routeAuth(
          Provider.LOCAL,
          makeRegisterBody({ email: 'a+b@example.com' }),
          'ip',
          'ua'
        )
      ).rejects.toThrow('Email with plus sign is not allowed');
    });

    it('creates only the invited user and membership when an addToOrg payload is given', async () => {
      const invite = { orgId: 'org-9', role: 'USER' as const, id: 'invite-1', roleId: 'role-member' };
      usersService.getUserByEmail.mockResolvedValue(null);
      organizationService.createInvitedUser.mockResolvedValue({
        user: { id: 'user-1', email: 'new@example.com' },
        membership: { id: 'uo-1', organizationId: 'org-9' },
      });

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody(),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.createInvitedUser).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'new@example.com' }),
        'ip',
        'ua',
        invite
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
      expect(result.addedOrg).toEqual({ id: 'uo-1', organizationId: 'org-9' });
      expect(usersService.updateUserAvatar).toHaveBeenCalledWith(
        'user-1',
        expect.stringContaining('https://www.gravatar.com/avatar/')
      );
    });

    it('DISABLE_REGISTRATION lets a valid invite create the invited user', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(5);
      const invite = {
        orgId: 'org-9',
        role: 'USER' as const,
        id: 'invite-1',
        roleId: 'role-member',
      };
      usersService.getUserByEmail.mockResolvedValue(null);
      organizationService.createInvitedUser.mockResolvedValue({
        user: { id: 'user-1', email: 'new@example.com' },
        membership: { id: 'uo-1', organizationId: 'org-9' },
      });

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeRegisterBody(),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.createInvitedUser).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'new@example.com' }),
        'ip',
        'ua',
        invite
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.getCount).not.toHaveBeenCalled();
      expect(result.addedOrg).toEqual({ id: 'uo-1', organizationId: 'org-9' });
    });

    it('DISABLE_REGISTRATION still refuses without an invite', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(5);
      usersService.getUserByEmail.mockResolvedValue(null);

      await expect(
        service.routeAuth(Provider.LOCAL, makeRegisterBody(), 'ip', 'ua')
      ).rejects.toThrow('Registration is disabled');

      expect(organizationService.createInvitedUser).not.toHaveBeenCalled();
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
    });

    it('does not create an org, session, or email when the invited join fails', async () => {
      usersService.getUserByEmail.mockResolvedValue(null);
      organizationService.createInvitedUser.mockRejectedValue(new Error('invite refused'));

      await expect(
        service.routeAuth(
          Provider.LOCAL,
          makeRegisterBody(),
          'ip',
          'ua',
          { orgId: 'org-9', role: 'USER', id: 'invite-1', roleId: 'role-member' }
        )
      ).rejects.toThrow('invite refused');

      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
      expect(usersService.createSession).not.toHaveBeenCalled();
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('routeAuth — LOCAL login', () => {
    const existingUser = {
      id: 'user-1',
      email: 'user@example.com',
      password: 'hashed',
      activated: true,
    };

    it('rejects an unknown email and runs the bcrypt compare against the dummy hash', async () => {
      usersService.getUserByEmail.mockResolvedValue(null);

      await expect(
        service.routeAuth(Provider.LOCAL, makeLoginBody(), 'ip', 'ua')
      ).rejects.toThrow('Invalid user name or password');

      expect(authCheckerMock.comparePassword).toHaveBeenCalledTimes(1);
      expect(authCheckerMock.comparePassword).toHaveBeenCalledWith(
        'password123',
        DUMMY_PASSWORD_HASH
      );
    });

    it('rejects an unknown email even when the dummy compare reports a match', async () => {
      usersService.getUserByEmail.mockResolvedValue(null);
      authCheckerMock.comparePassword.mockReturnValue(true);

      await expect(
        service.routeAuth(Provider.LOCAL, makeLoginBody(), 'ip', 'ua')
      ).rejects.toThrow('Invalid user name or password');
      expect(usersService.createSession).not.toHaveBeenCalled();
    });

    it('rejects a wrong password', async () => {
      usersService.getUserByEmail.mockResolvedValue(existingUser);
      authCheckerMock.comparePassword.mockReturnValue(false);

      await expect(
        service.routeAuth(Provider.LOCAL, makeLoginBody(), 'ip', 'ua')
      ).rejects.toThrow('Invalid user name or password');
    });

    it('rejects a wrong password for a non-activated user without revealing activation state', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        ...existingUser,
        activated: false,
      });
      authCheckerMock.comparePassword.mockReturnValue(false);

      await expect(
        service.routeAuth(Provider.LOCAL, makeLoginBody(), 'ip', 'ua')
      ).rejects.toThrow('Invalid user name or password');
    });

    it('rejects a non-activated user', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        ...existingUser,
        activated: false,
      });
      authCheckerMock.comparePassword.mockReturnValue(true);

      await expect(
        service.routeAuth(Provider.LOCAL, makeLoginBody(), 'ip', 'ua')
      ).rejects.toThrow('User is not activated');
      expect(usersService.activateUser).not.toHaveBeenCalled();
    });

    it('activates a pending user on login when email delivery is off', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        ...existingUser,
        activated: false,
      });
      authCheckerMock.comparePassword.mockReturnValue(true);
      notificationService.hasEmailProvider.mockReturnValue(false);

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeLoginBody(),
        'ip',
        'ua'
      );

      expect(usersService.activateUser).toHaveBeenCalledWith('user-1');
      expect(usersService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', ip: 'ip', userAgent: 'ua' })
      );
      expect(result.jwt).toBe('jwt:user-1');
      expect(authCheckerMock.signJWT).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1', activated: true })
      );
    });

    it('keeps pending accounts closed when a wrong password is supplied', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        ...existingUser,
        activated: false,
      });
      authCheckerMock.comparePassword.mockReturnValue(false);
      notificationService.hasEmailProvider.mockReturnValue(false);

      await expect(
        service.routeAuth(Provider.LOCAL, makeLoginBody(), 'ip', 'ua')
      ).rejects.toThrow('Invalid user name or password');
      expect(usersService.activateUser).not.toHaveBeenCalled();
    });

    it('logs in: signs a jwt without the password and opens a session', async () => {
      usersService.getUserByEmail.mockResolvedValue({ ...existingUser });
      authCheckerMock.comparePassword.mockReturnValue(true);

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeLoginBody(),
        'ip',
        'ua'
      );

      expect(result.jwt).toBe('jwt:user-1');
      expect(result.addedOrg).toBe(false);
      expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
      expect(authCheckerMock.signJWT).toHaveBeenCalledWith(
        expect.not.objectContaining({ password: expect.anything() })
      );
      expect(authCheckerMock.signJWT).toHaveBeenCalledWith(
        expect.objectContaining({ sid: 'session-1' })
      );
    });

    it('existing LOCAL user with invite is added via addUserToOrg', async () => {
      const invite = {
        orgId: 'org-9',
        role: 'ADMIN' as const,
        id: 'invite-1',
        roleId: 'role-admin',
      };
      usersService.getUserByEmail.mockResolvedValue({ ...existingUser });
      authCheckerMock.comparePassword.mockReturnValue(true);
      organizationService.addUserToOrg.mockResolvedValue({
        id: 'uo-1',
        organizationId: 'org-9',
      });

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeLoginBody(),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.addUserToOrg).toHaveBeenCalledWith(
        'user-1',
        'invite-1',
        'org-9',
        'ADMIN',
        'role-admin'
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.createInvitedUser).not.toHaveBeenCalled();
      expect(result.addedOrg).toEqual({ id: 'uo-1', organizationId: 'org-9' });
    });

    it('logs in but returns why an invite could not be joined', async () => {
      const invite = {
        orgId: 'org-9',
        role: 'ADMIN' as const,
        id: 'invite-1',
        roleId: 'role-admin',
      };
      usersService.getUserByEmail.mockResolvedValue({ ...existingUser });
      authCheckerMock.comparePassword.mockReturnValue(true);
      organizationService.addUserToOrg.mockResolvedValue(false);
      organizationService.getInviteJoinFailureReason.mockResolvedValue(
        'invitation_already_used'
      );

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeLoginBody(),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.addUserToOrg).toHaveBeenCalledWith(
        'user-1',
        'invite-1',
        'org-9',
        'ADMIN',
        'role-admin'
      );
      expect(
        organizationService.getInviteJoinFailureReason
      ).toHaveBeenCalledWith('invite-1', 'org-9');
      expect(result.addedOrg).toBe(false);
      expect(result.inviteError).toBe('invitation_already_used');
      expect(result.jwt).toBe('jwt:user-1');
    });

    it('logs in but returns why an invite could not be joined', async () => {
      const invite = {
        orgId: 'org-9',
        role: 'ADMIN' as const,
        id: 'invite-1',
        roleId: 'role-admin',
      };
      usersService.getUserByEmail.mockResolvedValue({ ...existingUser });
      authCheckerMock.comparePassword.mockReturnValue(true);
      organizationService.addUserToOrg.mockResolvedValue(false);
      organizationService.getInviteJoinFailureReason.mockResolvedValue(
        'invitation_already_used'
      );

      const result = await service.routeAuth(
        Provider.LOCAL,
        makeLoginBody(),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.addUserToOrg).toHaveBeenCalledWith(
        'user-1',
        'invite-1',
        'org-9',
        'ADMIN',
        'role-admin'
      );
      expect(
        organizationService.getInviteJoinFailureReason
      ).toHaveBeenCalledWith('invite-1', 'org-9');
      expect(result.addedOrg).toBe(false);
      expect(result.inviteError).toBe('invitation_already_used');
      expect(result.jwt).toBe('jwt:user-1');
    });

    it('logs in and reports a generic invite failure when a stale invite join throws', async () => {
      const invite = {
        orgId: 'org-9',
        role: 'ADMIN' as const,
        id: 'invite-1',
        roleId: 'deleted-role',
      };
      usersService.getUserByEmail.mockResolvedValue({ ...existingUser });
      authCheckerMock.comparePassword.mockReturnValue(true);
      organizationService.addUserToOrg.mockRejectedValue(
        new BadRequestException('Role not found in organization')
      );
      const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      try {
        const result = await service.routeAuth(
          Provider.LOCAL,
          makeLoginBody(),
          'ip',
          'ua',
          invite
        );

        expect(result.addedOrg).toBe(false);
        expect(result.inviteError).toBe('invitation_join_failed');
        expect(result.jwt).toBe('jwt:user-1');
        expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
        expect(usersService.createSession).toHaveBeenCalledWith(
          expect.objectContaining({ userId: 'user-1' })
        );
        expect(
          organizationService.getInviteJoinFailureReason
        ).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('Invite join failed at login'),
          AuthService.name
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('routeAuth — provider login/registration', () => {
    it('returns the existing user for a known provider id', async () => {
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });

      const result = await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1' }) }),
        'ip',
        'ua'
      );

      expect(providerManager.getProvider).toHaveBeenCalledWith(Provider.GITHUB);
      expect(usersService.getUserByProvider).toHaveBeenCalledWith(
        'gh-1',
        Provider.GITHUB
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(result.jwt).toBe('jwt:user-1');
    });

    it('rejects an existing provider user that is deactivated', async () => {
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        activated: false,
      });

      await expect(
        service.routeAuth(
          Provider.GITHUB,
          makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1' }) }),
          'ip',
          'ua'
        )
      ).rejects.toThrow('User is not activated');
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
      expect(usersService.createSession).not.toHaveBeenCalled();
    });

    it('existing provider user with invite joins via addUserToOrg', async () => {
      const invite = {
        orgId: 'org-9',
        role: 'ADMIN' as const,
        id: 'invite-1',
        roleId: 'role-admin',
      };
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      organizationService.addUserToOrg.mockResolvedValue({
        id: 'uo-1',
        organizationId: 'org-9',
      });

      const result = await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1' }) }),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.addUserToOrg).toHaveBeenCalledWith(
        'user-1',
        'invite-1',
        'org-9',
        'ADMIN',
        'role-admin'
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.createInvitedUser).not.toHaveBeenCalled();
      expect(result.addedOrg).toEqual({ id: 'uo-1', organizationId: 'org-9' });
    });

    it('rejects an invalid provider token', async () => {
      providerInstance.getUser.mockResolvedValue(null);

      await expect(
        service.routeAuth(
          Provider.GITHUB,
          makeRegisterBody({ providerToken: 'bad' }),
          'ip',
          'ua'
        )
      ).rejects.toThrow('Invalid provider token');
      // A credential that does not authenticate is never consumed.
      expect(providerInstance.consumeToken).not.toHaveBeenCalled();
    });

    it.each([
      '00000000-0000-4000-8000-000000000000',
      'not-a-uuid',
    ])(
      'rejects an unknown Farcaster signer %j with a 400 on register (KAN-1602)',
      async (signerUuid) => {
        const originalKey = process.env.NEYNAR_SECRET_KEY;
        process.env.NEYNAR_SECRET_KEY = 'neynar-test-key';
        try {
          providerManager.getProvider.mockReturnValue(
            wrapcastAuthModule.create({ extras: {} } as never)
          );
          lookupSigner.mockRejectedValueOnce(
            Object.assign(new Error('Signer not found'), {
              response: { status: 404 },
            })
          );

          await expect(
            service.routeAuth(
              Provider.FARCASTER,
              makeRegisterBody({
                providerToken: signerUuid,
                email: 'new@example.com',
              }),
              'ip',
              'ua'
            )
          ).rejects.toBeInstanceOf(BadRequestException);

          expect(usersService.getUserByProvider).not.toHaveBeenCalled();
          expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
          expect(usersService.createSession).not.toHaveBeenCalled();
          expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
        } finally {
          if (originalKey === undefined) delete process.env.NEYNAR_SECRET_KEY;
          else process.env.NEYNAR_SECRET_KEY = originalKey;
        }
      }
    );

    it('rejects an empty provider identity before any lookup and issues no session (KAN-1332)', async () => {
      // Farcaster and Wallet adapters used to return the truthy { id: '',
      // email: '' } when they could not verify the caller. That resolved to the
      // single shared ''-provider account, so anyone repeating the request was
      // logged into it.
      providerInstance.getUser.mockResolvedValue({ id: '', email: '' });

      await expect(
        service.routeAuth(
          Provider.FARCASTER,
          makeRegisterBody({
            providerToken: undefined,
            email: 'anyone@corp.com',
            company: 'abc',
            name: 'n',
          }),
          'ip',
          'ua'
        )
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(usersService.createSession).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('rejects a whitespace-only provider identity', async () => {
      providerInstance.getUser.mockResolvedValue({ id: '   ', email: 'x@y.com' });

      await expect(
        service.routeAuth(
          Provider.WALLET,
          makeRegisterBody({ providerToken: 'payload' }),
          'ip',
          'ua'
        )
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
    });

    it.each(['undefined', 'null', ' undefined '])(
      'rejects the stringified missing provider identity %j before any lookup (KAN-1511)',
      async (id) => {
        // GitHub's String(userData.id) and any adapter given a numeric or
        // missing subject can produce these. They are truthy and non-blank, so
        // the shared account lookup used to match them (KAN-1511).
        providerInstance.getUser.mockResolvedValue({
          id,
          email: `fb_${id}@facebook.login.postmill.local`,
        });
        usersService.getUserByProvider.mockResolvedValue({ id: 'user-1' });

        await expect(
          service.routeAuth(
            Provider.FACEBOOK,
            makeRegisterBody({ providerToken: 'bad-token' }),
            'ip',
            'ua'
          )
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(usersService.getUserByProvider).not.toHaveBeenCalled();
        expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
        expect(usersService.createSession).not.toHaveBeenCalled();
        expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
      }
    );

    it('rejects a non-string provider identity instead of throwing a TypeError', async () => {
      providerInstance.getUser.mockResolvedValue({
        id: 123,
        email: 'fb_123@facebook.login.postmill.local',
      });

      await expect(
        service.routeAuth(
          Provider.FACEBOOK,
          makeRegisterBody({ providerToken: 'bad-token' }),
          'ip',
          'ua'
        )
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
    });

    it('refuses a provider that is not configured before any user lookup', async () => {
      providerManager.isConfigured.mockResolvedValue(false);

      await expect(
        service.routeAuth(
          Provider.FARCASTER,
          makeRegisterBody({ providerToken: undefined, email: 'anyone@corp.com' }),
          'ip',
          'ua'
        )
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(providerManager.getProvider).not.toHaveBeenCalled();
      expect(providerInstance.getUser).not.toHaveBeenCalled();
      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
    });

    it('does not require consumeToken for reuse-based providers', async () => {
      delete (providerInstance as { consumeToken?: unknown }).consumeToken;
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        activated: true,
      });

      const result = await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1' }) }),
        'ip',
        'ua'
      );

      expect(result.jwt).toBe('jwt:user-1');
    });

    it('rejects new provider users when registration is disabled', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(1);
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue(null);

      await expect(
        service.routeAuth(
          Provider.GITHUB,
          makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1' }) }),
          'ip',
          'ua'
        )
      ).rejects.toThrow('Registration is disabled');
    });

    it('registers a new provider user: org created, newsletter, postRegistration, provider picture', async () => {
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-2',
        users: [{ user: { id: 'user-2', email: 'gh@example.com' } }],
      });

      const ticket = await providerTicket(Provider.GITHUB, {
        id: 'gh-1',
        email: 'gh@example.com',
        name: 'GH User',
        picture: 'https://avatars.example.com/gh-1.png',
      });

      const result = await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: ticket, preferredLanguage: 'fr' }),
        'ip',
        'ua'
      );

      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'gh@example.com',
          provider: Provider.GITHUB,
          providerId: 'gh-1',
          password: '',
          preferredLanguage: 'fr',
        }),
        'ip',
        'ua',
        { enforceBootstrapLimit: false }
      );
      expect(newsletterRegister).toHaveBeenCalledWith('gh@example.com');
      expect(providerInstance.postRegistration).toHaveBeenCalledWith(
        ticket,
        'org-2'
      );
      expect(usersService.updateUserAvatar).toHaveBeenCalledWith(
        'user-2',
        'https://avatars.example.com/gh-1.png'
      );
      expect(result.jwt).toBe('jwt:user-2');
    });

    it('marks an empty-instance provider bootstrap for the repository atomic guard', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(0);
      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'gh@example.com',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-2',
        users: [{ user: { id: 'user-2', email: 'gh@example.com' } }],
      });

      await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1', email: 'gh@example.com' }) }),
        'ip',
        'ua'
      );

      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({ provider: Provider.GITHUB, providerId: 'gh-1' }),
        'ip',
        'ua',
        { enforceBootstrapLimit: true }
      );
    });

    it('keeps GENERIC SSO provisioning unrestricted when registration is disabled', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(3);
      providerInstance.getUser.mockResolvedValue({
        id: 'oidc-1',
        email: 'sso@example.com',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-5',
        users: [{ user: { id: 'user-5', email: 'sso@example.com' } }],
      });

      await service.routeAuth(
        Provider.GENERIC,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GENERIC, { id: 'oidc-1', email: 'sso@example.com' }) }),
        'ip',
        'ua'
      );

      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: Provider.GENERIC,
          providerId: 'oidc-1',
        }),
        'ip',
        'ua',
        { enforceBootstrapLimit: false }
      );
    });

    it('registers an invited provider user without creating a personal org', async () => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'admin@example.com';
      const invite = { orgId: 'org-9', role: 'USER' as const, id: 'invite-1', roleId: 'role-member' };
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createInvitedUser.mockResolvedValue({
        user: { id: 'user-2', email: 'gh@example.com' },
        membership: { id: 'uo-1', organizationId: 'org-9' },
      });

      const ticket = await providerTicket(Provider.GOOGLE, {
        id: 'google-1',
        email: 'gh@example.com',
        name: 'GH User',
      });

      const result = await service.routeAuth(
        Provider.GOOGLE,
        makeRegisterBody({ providerToken: ticket }),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.createInvitedUser).toHaveBeenCalledWith(
        expect.objectContaining({ provider: Provider.GOOGLE, providerId: 'google-1' }),
        'ip',
        'ua',
        invite
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
      expect(providerInstance.postRegistration).toHaveBeenCalledWith(ticket, 'org-9');
      expect(notificationService.sendEmail).not.toHaveBeenCalledWith(
        'admin@example.com',
        expect.any(String),
        expect.any(String)
      );
      expect(result.addedOrg).toEqual({ id: 'uo-1', organizationId: 'org-9' });
      expect(result.jwt).toBe('jwt:user-2');
    });

    it('DISABLE_REGISTRATION lets a valid invite create the invited provider user', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(5);
      const invite = {
        orgId: 'org-9',
        role: 'USER' as const,
        id: 'invite-1',
        roleId: 'role-member',
      };
      providerInstance.getUser.mockResolvedValue({
        id: 'google-1',
        email: 'gh@example.com',
        name: 'GH User',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createInvitedUser.mockResolvedValue({
        user: { id: 'user-2', email: 'gh@example.com' },
        membership: { id: 'uo-1', organizationId: 'org-9' },
      });

      const result = await service.routeAuth(
        Provider.GOOGLE,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GOOGLE, { id: 'google-1', email: 'gh@example.com', name: 'GH User' }) }),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.createInvitedUser).toHaveBeenCalledWith(
        expect.objectContaining({ provider: Provider.GOOGLE, providerId: 'google-1' }),
        'ip',
        'ua',
        invite
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.getCount).not.toHaveBeenCalled();
      expect(result.addedOrg).toEqual({ id: 'uo-1', organizationId: 'org-9' });
    });

    it('GENERIC invitee with DISABLE_REGISTRATION=true uses createInvitedUser', async () => {
      process.env.DISABLE_REGISTRATION = 'true';
      organizationService.getCount.mockResolvedValue(5);
      const invite = {
        orgId: 'org-9',
        role: 'USER' as const,
        id: 'invite-1',
        roleId: 'role-member',
      };
      providerInstance.getUser.mockResolvedValue({
        id: 'generic-1',
        email: 'sso@example.com',
        name: 'SSO User',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createInvitedUser.mockResolvedValue({
        user: { id: 'user-2', email: 'sso@example.com' },
        membership: { id: 'uo-1', organizationId: 'org-9' },
      });

      const result = await service.routeAuth(
        Provider.GENERIC,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GENERIC, { id: 'generic-1', email: 'sso@example.com', name: 'SSO User' }) }),
        'ip',
        'ua',
        invite
      );

      expect(organizationService.createInvitedUser).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: Provider.GENERIC,
          providerId: 'generic-1',
        }),
        'ip',
        'ua',
        invite
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
      expect(result.addedOrg).toEqual({ id: 'uo-1', organizationId: 'org-9' });
    });

    it('converges on the winner when a concurrent registration creates the same provider identity', async () => {
      providerInstance.getUser.mockResolvedValue({ id: 'apple-1' });
      usersService.getUserByProvider
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'user-winner', email: 'winner@example.com' });
      organizationService.createOrgAndUser.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      );

      const result = await service.routeAuth(
        Provider.APPLE,
        makeRegisterBody({
          providerToken: await providerTicket(Provider.APPLE, { id: 'apple-1' }),
          email: 'loser@example.com',
          company: 'Loser Co',
        }),
        'ip',
        'ua'
      );

      expect(result.jwt).toBe('jwt:user-winner');
      expect(result.addedOrg).toBe(false);
      expect(usersService.getUserByProvider).toHaveBeenCalledTimes(2);
      expect(usersService.getUserByProvider).toHaveBeenLastCalledWith(
        'apple-1',
        Provider.APPLE
      );
      expect(newsletterRegister).not.toHaveBeenCalled();
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
      expect(providerInstance.postRegistration).not.toHaveBeenCalled();
      expect(usersService.updateUserAvatar).not.toHaveBeenCalled();
    });

    it('rethrows a non-identity unique violation when no provider user exists', async () => {
      providerInstance.getUser.mockResolvedValue({
        id: 'apple-2',
        email: 'taken@example.com',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      );

      await expect(
        service.routeAuth(
          Provider.APPLE,
          makeRegisterBody({ providerToken: await providerTicket(Provider.APPLE, { id: 'apple-2', email: 'taken@example.com' }) }),
          'ip',
          'ua'
        )
      ).rejects.toThrow('Unique constraint failed');
      expect(newsletterRegister).not.toHaveBeenCalled();
      expect(providerInstance.postRegistration).not.toHaveBeenCalled();
    });

    it('survives a newsletter signup failure (registration still succeeds)', async () => {
      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'gh@example.com',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-2',
        users: [{ user: { id: 'user-2', email: 'gh@example.com' } }],
      });
      newsletterRegister.mockRejectedValueOnce(new Error('beehiiv down'));

      const result = await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1', email: 'gh@example.com' }) }),
        'ip',
        'ua'
      );

      expect(result.jwt).toBe('jwt:user-2');
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'gh@example.com',
        'Welcome to Postmill',
        expect.any(String),
        'support@postmill.ai'
      );
    });

    it('survives a postRegistration failure (registration still succeeds)', async () => {
      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'gh@example.com',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-2',
        users: [{ user: { id: 'user-2', email: 'gh@example.com' } }],
      });
      providerInstance.postRegistration.mockRejectedValue(new Error('boom'));

      const result = await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1', email: 'gh@example.com' }) }),
        'ip',
        'ua'
      );

      expect(result.jwt).toBe('jwt:user-2');
      // No provider picture → Gravatar fallback from the user's email.
      const md5 = crypto
        .createHash('md5')
        .update('gh@example.com')
        .digest('hex');
      expect(usersService.updateUserAvatar).toHaveBeenCalledWith(
        'user-2',
        `https://www.gravatar.com/avatar/${md5}?d=404&s=200`
      );
    });

    it('sends welcome + admin emails for a new provider user (new tenant)', async () => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'admin@example.com';
      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'gh@example.com',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-2',
        users: [{ user: { id: 'user-2', email: 'gh@example.com' } }],
      });

      await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1', email: 'gh@example.com' }), company: 'Acme' }),
        'ip',
        'ua'
      );

      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'gh@example.com',
        'Welcome to Postmill',
        expect.stringContaining('docs.postmill.ai/user-guide'),
        'support@postmill.ai'
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'admin@example.com',
        'New Postmill signup: gh@example.com',
        expect.stringContaining('Acme')
      );
    });

    it('escapes registrant-controlled company markup in the admin signup email', async () => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'admin@example.com';
      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'gh@example.com',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-2',
        users: [{ user: { id: 'user-2', email: 'gh@example.com' } }],
      });

      await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({
          providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1', email: 'gh@example.com' }),
          company:
            '<img src="https://attacker.example/pixel"> & <a href="https://phish.example">click</a>',
        }),
        'ip',
        'ua'
      );

      const adminEmail = notificationService.sendEmail.mock.calls.find(
        ([to]) => to === 'admin@example.com'
      );
      expect(adminEmail).toBeDefined();
      const html = adminEmail![2] as string;
      expect(html).toContain(
        '&lt;img src=&quot;https://attacker.example/pixel&quot;&gt; &amp; &lt;a href=&quot;https://phish.example&quot;&gt;click&lt;/a&gt;'
      );
      expect(html).not.toContain('<img');
      expect(html).not.toContain('<a href="https://phish.example">');
    });

    it('sends neither email when the provider user already exists', async () => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'admin@example.com';
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });

      await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1' }) }),
        'ip',
        'ua'
      );

      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });

    it('skips the welcome email for synthetic addresses but still alerts the admin', async () => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'admin@example.com';
      providerInstance.getUser.mockResolvedValue({
        id: 'x-1',
        email: 'x_123@x.login.postmill.local',
      });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-3',
        users: [
          { user: { id: 'user-3', email: 'x_123@x.login.postmill.local' } },
        ],
      });

      await service.routeAuth(
        Provider.GENERIC,
        makeRegisterBody({ providerToken: await providerTicket(Provider.GENERIC, { id: 'x-1', email: 'x_123@x.login.postmill.local' }) }),
        'ip',
        'ua'
      );

      const calls = notificationService.sendEmail.mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe('admin@example.com');
    });

    it('registers with the user-supplied email when the provider returned none (emailRequired re-prompt)', async () => {
      providerInstance.getUser.mockResolvedValue({ id: 'apple-1' });
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-4',
        users: [{ user: { id: 'user-4', email: 'prompted@example.com' } }],
      });

      const result = await service.routeAuth(
        Provider.APPLE,
        makeRegisterBody({
          providerToken: await providerTicket(Provider.APPLE, { id: 'apple-1' }),
          email: 'prompted@example.com',
        }),
        'ip',
        'ua'
      );

      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'prompted@example.com',
          emailVerified: false,
          provider: Provider.APPLE,
          providerId: 'apple-1',
          password: '',
        }),
        'ip',
        'ua',
        { enforceBootstrapLimit: false }
      );
      expect(newsletterRegister).toHaveBeenCalledWith('prompted@example.com');
      expect(result.jwt).toBe('jwt:user-4');
    });

    it('rejects registration when neither the provider nor the user supplies an email', async () => {
      providerInstance.getUser.mockResolvedValue({ id: 'apple-1' });
      usersService.getUserByProvider.mockResolvedValue(null);

      await expect(
        service.routeAuth(
          Provider.APPLE,
          makeRegisterBody({ providerToken: await providerTicket(Provider.APPLE, { id: 'apple-1' }), email: undefined }),
          'ip',
          'ua'
        )
      ).rejects.toThrow(
        'An email address is required to complete registration'
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
    });    it.each([
      Provider.GOOGLE,
      Provider.GENERIC,
      Provider.GITHUB,
      Provider.FACEBOOK,
      Provider.LINKEDIN,
      Provider.X,
    ])(
      'rejects a raw %s access token issued to another OAuth app',
      async (provider) => {
        await expect(
          service.routeAuth(
            provider,
            makeRegisterBody({ providerToken: 'foreign-app-access-token' }),
            'ip',
            'ua'
          )
        ).rejects.toThrow('Invalid provider token');
        expect(providerInstance.getUser).not.toHaveBeenCalled();
      }
    );

    it('upgrades an existing account on sign-in when the provider asserts a verified matching address', async () => {
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        email: 'gh@example.com',
        emailVerified: false,
        activated: true,
      });
      usersService.verifyUserEmail.mockResolvedValue({
        id: 'user-1',
        email: 'gh@example.com',
        emailVerified: true,
      });

      const result = await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({
          providerToken: await providerTicket(Provider.GITHUB, {
            id: 'gh-1',
            email: 'Gh@Example.com',
            emailVerified: true,
          }),
        }),
        'ip',
        'ua'
      );

      expect(usersService.verifyUserEmail).toHaveBeenCalledWith('user-1');
      expect(result.jwt).toBe('jwt:user-1');
    });

    it('never upgrades an existing account from a provider-asserted address that differs from the stored one', async () => {
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        email: 'victim@example.com',
        emailVerified: false,
        activated: true,
      });

      await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({
          providerToken: await providerTicket(Provider.GITHUB, {
            id: 'gh-1',
            email: 'attacker@example.com',
            emailVerified: true,
          }),
        }),
        'ip',
        'ua'
      );

      expect(usersService.verifyUserEmail).not.toHaveBeenCalled();
    });

    it('rejects a ticket minted for a different provider', async () => {
      await expect(
        service.routeAuth(
          Provider.GOOGLE,
          makeRegisterBody({
            providerToken: await providerTicket(Provider.GITHUB, { id: 'gh-1' }),
          }),
          'ip',
          'ua'
        )
      ).rejects.toThrow('Invalid provider token');
    });

    it('rejects a tampered ticket', async () => {
      const ticket = await providerTicket(Provider.GITHUB, { id: 'gh-1' });

      await expect(
        service.routeAuth(
          Provider.GITHUB,
          makeRegisterBody({ providerToken: `${ticket}x` }),
          'ip',
          'ua'
        )
      ).rejects.toThrow('Invalid provider token');
    });

    it('redeems a wallet ticket without touching the provider credential again', async () => {
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      const ticket = await providerTicket(Provider.WALLET, {
        id: 'wallet_pk',
      });

      const result = await service.routeAuth(
        Provider.WALLET,
        makeRegisterBody({ providerToken: ticket }),
        'ip',
        'ua'
      );

      expect(result.jwt).toBe('jwt:user-1');
      // checkExists already burned the wallet challenge before minting the
      // ticket; the register/login hop must not replay it through the adapter.
      expect(providerInstance.getUser).not.toHaveBeenCalled();
      expect(providerInstance.consumeToken).not.toHaveBeenCalled();
    });

    it('rejects a replayed ticket', async () => {
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      const ticket = await providerTicket(Provider.GITHUB, { id: 'gh-1' });

      await service.routeAuth(
        Provider.GITHUB,
        makeRegisterBody({ providerToken: ticket }),
        'ip',
        'ua'
      );

      await expect(
        service.routeAuth(
          Provider.GITHUB,
          makeRegisterBody({ providerToken: ticket }),
          'ip',
          'ua'
        )
      ).rejects.toMatchObject({ status: 400 });
      expect(usersService.getUserByProvider).toHaveBeenCalledTimes(1);
      expect(authCheckerMock.signJWT).toHaveBeenCalledTimes(1);
    });

    it('rejects an expired ticket', async () => {
      vi.useFakeTimers();
      try {
        usersService.getUserByProvider.mockResolvedValue({ id: 'user-1' });
        const ticket = await providerTicket(Provider.GITHUB, { id: 'gh-1' });
        vi.setSystemTime(Date.now() + 11 * 60 * 1000);

        await expect(
          service.routeAuth(
            Provider.GITHUB,
            makeRegisterBody({ providerToken: ticket }),
            'ip',
            'ua'
          )
        ).rejects.toThrow('Invalid provider token');
        expect(usersService.getUserByProvider).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('stores a provider-asserted verified address as emailVerified', async () => {
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-5',
        users: [{ user: { id: 'user-5', email: 'verified@example.com' } }],
      });

      await service.routeAuth(
        Provider.GOOGLE,
        makeRegisterBody({
          providerToken: await providerTicket(Provider.GOOGLE, {
            id: 'google-1',
            email: 'verified@example.com',
            emailVerified: true,
          }),
        }),
        'ip',
        'ua'
      );

      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'verified@example.com',
          emailVerified: true,
        }),
        'ip',
        'ua',
        { enforceBootstrapLimit: false }
      );
    });

    it('never stores a synthetic provider address as verified, even if the adapter claims it', async () => {
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-6',
        users: [
          { user: { id: 'user-6', email: 'x_123@x.login.postmill.local' } },
        ],
      });

      await service.routeAuth(
        Provider.GENERIC,
        makeRegisterBody({
          providerToken: await providerTicket(Provider.GENERIC, {
            id: 'x-1',
            email: 'x_123@x.login.postmill.local',
            emailVerified: true,
          }),
        }),
        'ip',
        'ua'
      );

      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({ emailVerified: false }),
        'ip',
        'ua',
        { enforceBootstrapLimit: false }
      );
    });


  });

  // ── Org cookie ──

  describe('getOrgFromCookie', () => {
    it('returns false when there is no cookie', () => {
      expect(service.getOrgFromCookie(undefined)).toBe(false);
    });

    it('returns false for an unverifiable cookie', () => {
      authCheckerMock.verifyJWT.mockImplementation(() => {
        throw new Error('bad signature');
      });
      expect(service.getOrgFromCookie('garbage')).toBe(false);
    });

    it.each([
      ['session', { id: 'user-1', email: 'user@example.com', activated: true }],
      [
        'password-reset',
        { id: 'user-1', expires: dayjs().add(20, 'minutes').toISOString() },
      ],
      ['activation', { id: 'user-1', email: 'user@example.com', activated: false }],
    ])('returns false for a signed %s token', async (_name, payload) => {
      const { AuthService: RealAuthService } = await vi.importActual<
        typeof import('@postmill-ai/helpers/auth/auth.service')
      >('@postmill-ai/helpers/auth/auth.service');
      process.env.JWT_SECRET = 'auth-service-spec-secret';
      authCheckerMock.verifyJWT.mockImplementation((token) =>
        RealAuthService.verifyJWT(token)
      );

      expect(
        service.getOrgFromCookie(RealAuthService.signJWT(payload))
      ).toBe(false);
    });

    it('returns false for a signed invite without timeLimit', async () => {
      const { AuthService: RealAuthService } = await vi.importActual<
        typeof import('@postmill-ai/helpers/auth/auth.service')
      >('@postmill-ai/helpers/auth/auth.service');
      process.env.JWT_SECRET = 'auth-service-spec-secret';
      authCheckerMock.verifyJWT.mockImplementation((token) =>
        RealAuthService.verifyJWT(token)
      );
      const token = RealAuthService.signJWT({
        email: 'a@b.com',
        role: 'ADMIN',
        orgId: 'org-1',
        id: 'invite-1',
      });

      expect(service.getOrgFromCookie(token)).toBe(false);
    });

    it.each([
      { orgId: undefined },
      { orgId: '' },
      { orgId: 1 },
      { id: undefined },
      { id: '' },
      { id: 1 },
      { timeLimit: undefined },
      { timeLimit: 'not-a-date' },
      { timeLimit: dayjs().subtract(1, 'hour').toISOString() },
      { purpose: 'password_reset' },
      { purpose: 'activation' },
    ])('returns false for an invalid invite claim: %j', (claims) => {
      authCheckerMock.verifyJWT.mockReturnValue({
        email: 'a@b.com',
        role: 'ADMIN',
        orgId: 'org-1',
        id: 'invite-1',
        timeLimit: dayjs().add(1, 'hour').toISOString(),
        ...claims,
      });

      expect(service.getOrgFromCookie('cookie')).toBe(false);
    });

    it.each([undefined, 'invite'])(
      'returns the org payload while still valid (purpose: %s)',
      (purpose) => {
        const payload = {
          email: 'a@b.com',
          role: 'ADMIN',
          orgId: 'org-1',
          id: 'invite-1',
          timeLimit: dayjs().add(1, 'hour').toISOString(),
          purpose,
        };
        authCheckerMock.verifyJWT.mockReturnValue(payload);
        expect(service.getOrgFromCookie('cookie')).toEqual(payload);
      }
    );
  });

  // ── Password reset / activation ──

  describe('forgot', () => {
    it('returns false for an unknown email', async () => {
      usersService.getUserByEmail.mockResolvedValue(null);
      expect(await service.forgot('x@example.com')).toBe(false);
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });

    it('returns false for a provider-backed account', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        providerName: Provider.GITHUB,
      });
      expect(await service.forgot('x@example.com')).toBe(false);
    });

    it('emails a purpose-scoped, 20-minute reset link for a LOCAL account', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'x@example.com',
        providerName: Provider.LOCAL,
        password: 'hashed-password',
      });

      await service.forgot('x@example.com');

      expect(authCheckerMock.signPurposeJWT).toHaveBeenCalledWith(
        'password_reset',
        expect.objectContaining({
          id: 'user-1',
          pwd: resetFingerprint('hashed-password'),
        }),
        '20m'
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'x@example.com',
        'Reset your password',
        expect.stringContaining('jwt:user-1')
      );
    });

    it('resolves for a LOCAL account without waiting for the email enqueue', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'x@example.com',
        providerName: Provider.LOCAL,
        password: 'hashed-password',
      });
      notificationService.sendEmail.mockReturnValue(new Promise(() => {}));

      await expect(service.forgot('x@example.com')).resolves.toBeUndefined();
      expect(notificationService.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('resolves and logs when the email enqueue fails', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'x@example.com',
        providerName: Provider.LOCAL,
        password: 'hashed-password',
      });
      notificationService.sendEmail.mockRejectedValue(new Error('inngest down'));
      const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      try {
        await expect(service.forgot('x@example.com')).resolves.toBeUndefined();
        await vi.waitFor(() => {
          expect(warn).toHaveBeenCalledWith(
            'Password reset email failed: inngest down'
          );
        });
      } finally {
        warn.mockRestore();
      }
    });

    it('does not sign a reset link for an account without a password hash', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'x@example.com',
        providerName: Provider.LOCAL,
        password: null,
      });

      expect(await service.forgot('x@example.com')).toBe(false);
      expect(authCheckerMock.signPurposeJWT).not.toHaveBeenCalled();
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('forgotReturn', () => {
    const dto = {
      token: 't',
      password: 'newpass123',
      repeatPassword: 'newpass123',
    };
    const resetUser = {
      id: 'user-1',
      providerName: Provider.LOCAL,
      password: 'hashed-password',
    };
    const validPayload = () => ({
      id: 'user-1',
      purpose: 'password_reset',
      pwd: resetFingerprint('hashed-password'),
    });

    it('returns false for an expired reset token', async () => {
      // verifyJWT enforces the 20-minute exp; an expired token throws.
      authCheckerMock.verifyJWT.mockImplementation(() => {
        throw new Error('jwt expired');
      });

      expect(await service.forgotReturn(dto)).toBe(false);
      expect(usersService.resetPasswordWithToken).not.toHaveBeenCalled();
    });

    it('rejects a token without the reset purpose', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        pwd: resetFingerprint('hashed-password'),
      });

      expect(await service.forgotReturn(dto)).toBe(false);
      expect(usersService.resetPasswordWithToken).not.toHaveBeenCalled();
    });

    it('rejects an activation token presented to forgotReturn', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        ...validPayload(),
        purpose: 'activation',
      });

      expect(await service.forgotReturn(dto)).toBe(false);
      expect(usersService.resetPasswordWithToken).not.toHaveBeenCalled();
    });

    it('rejects a pre-deploy reset link that carries no purpose', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        expires: dayjs().add(10, 'minutes').format('YYYY-MM-DD HH:mm:ss'),
      });

      expect(await service.forgotReturn(dto)).toBe(false);
      expect(usersService.resetPasswordWithToken).not.toHaveBeenCalled();
    });

    it('rejects a reset token after the password changed', async () => {
      authCheckerMock.verifyJWT.mockReturnValue(validPayload());
      usersService.getUserById.mockResolvedValue({
        ...resetUser,
        password: 'different-hash',
      });

      expect(await service.forgotReturn(dto)).toBe(false);
      expect(usersService.resetPasswordWithToken).not.toHaveBeenCalled();
    });

    it('atomically consumes the token and lets the repository revoke sessions', async () => {
      authCheckerMock.verifyJWT.mockReturnValue(validPayload());
      usersService.getUserById.mockResolvedValue(resetUser);

      await expect(service.forgotReturn(dto)).resolves.toBe(true);

      expect(usersService.resetPasswordWithToken).toHaveBeenCalledWith(
        'user-1',
        'hashed-password',
        'newpass123'
      );
      expect(usersService.updatePassword).not.toHaveBeenCalled();
      expect(usersService.revokeAllUserSessions).not.toHaveBeenCalled();
    });

    it('lets only one of two concurrent redemptions update the password', async () => {
      let currentHash: string | null = 'hashed-password';
      let passwordWrites = 0;
      let arrived = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const waitForBothReaders = async () => {
        arrived += 1;
        if (arrived === 2) {
          release();
        }
        await gate;
      };
      authCheckerMock.verifyJWT.mockReturnValue(validPayload());
      usersService.getUserById.mockImplementation(async () => {
        const snapshot = { ...resetUser, password: currentHash };
        await waitForBothReaders();
        return snapshot;
      });
      usersService.resetPasswordWithToken.mockImplementation(
        async (_id: string, oldHash: string, newPassword: string) => {
          if (currentHash !== oldHash) {
            return false;
          }
          currentHash = `hash:${newPassword}`;
          passwordWrites += 1;
          return true;
        }
      );
      // Mirrors the pre-fix unconditional update path so a regression back to
      // it produces two successes and two writes.
      usersService.updatePassword.mockImplementation(
        async (_id: string, newPassword: string) => {
          currentHash = `hash:${newPassword}`;
          passwordWrites += 1;
          return { id: 'user-1' };
        }
      );

      const results = await Promise.all([
        service.forgotReturn({ ...dto, password: 'newpassA', repeatPassword: 'newpassA' }),
        service.forgotReturn({ ...dto, password: 'newpassB', repeatPassword: 'newpassB' }),
      ]);

      expect(results.filter(Boolean)).toHaveLength(1);
      expect(results.filter((result) => !result)).toHaveLength(1);
      expect(passwordWrites).toBe(1);
      expect(usersService.updatePassword).not.toHaveBeenCalled();
      expect(usersService.resetPasswordWithToken).toHaveBeenCalledTimes(2);
    });
  });

  describe('activate', () => {
    it('activates a pending user with an activation-purpose token and returns a fresh session-bound jwt', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
        sid: 'session-1',
        purpose: 'activation',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });
      usersService.getSessionById.mockResolvedValue({
        id: 'session-1',
        userId: 'user-1',
        revokedAt: null,
        expiresAt: dayjs().add(30, 'day').toDate(),
      });

      const result = await service.activate('code', 'new-password', 'visitor-1');

      expect(usersService.getUserById).toHaveBeenCalledWith('user-1');
      expect(usersService.activateUserWithPassword).toHaveBeenCalledWith(
        'user-1',
        'new-password'
      );
      expect(usersService.getSessionById).toHaveBeenCalledWith('session-1');
      expect(usersService.createSession).not.toHaveBeenCalled();
      expect(result).toBe('jwt:user-1');
      // The session JWT must be signed from the fresh DB row — never the
      // verified activation payload, whose exp claim makes sign({expiresIn})
      // throw (live-probed 500 on prod before this fix).
      expect(authCheckerMock.signJWT.mock.calls.at(-1)[0]).not.toHaveProperty('exp');
      expect(authCheckerMock.signJWT.mock.calls.at(-1)[0]).not.toHaveProperty('purpose');
      expect(authCheckerMock.signJWT.mock.calls.at(-1)[0]).toHaveProperty(
        'sid',
        'session-1'
      );
    });

    it('still activates with a link mailed before the purpose claim existed', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });

      expect(await service.activate('code', 'new-password', 'visitor-1')).toBe('jwt:user-1');
      expect(usersService.activateUserWithPassword).toHaveBeenCalledWith(
        'user-1',
        'new-password'
      );
    });

    it('replaces the password stored before activation so the old one cannot sign in', async () => {
      // KAN-864: the pending account may have been created by someone who does
      // not own the mailbox, with a password of their choosing. Activation is
      // the mailbox owner's first proof of control, so it must overwrite —
      // never preserve — that pre-activation password.
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({
        id: 'user-1',
        activated: false,
        password: 'hash-of-attacker-password',
      });

      await service.activate('code', 'victim-chosen-password', 'visitor-1');

      expect(usersService.activateUserWithPassword).toHaveBeenCalledWith(
        'user-1',
        'victim-chosen-password'
      );
    });

    it('refuses to activate without a password', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
        purpose: 'activation',
      });

      expect(await service.activate('code', '', 'visitor-1')).toBe(false);
      expect(usersService.getUserById).not.toHaveBeenCalled();
      expect(usersService.activateUserWithPassword).not.toHaveBeenCalled();
    });

    it('rejects a real session token used as an activation code', async () => {
      const { AuthService: RealAuthService } = await vi.importActual<
        typeof import('@postmill-ai/helpers/auth/auth.service')
      >('@postmill-ai/helpers/auth/auth.service');
      process.env.JWT_SECRET = 'auth-service-spec-secret';
      const code = RealAuthService.signJWT({
        id: 'user-1',
        email: 'x@example.com',
        activated: true,
      });
      authCheckerMock.verifyJWT.mockImplementationOnce((token) =>
        RealAuthService.verifyJWT(token)
      );

      expect(await service.activate(code, 'new-password', 'visitor-1')).toBeNull();
      expect(usersService.getUserById).not.toHaveBeenCalled();
      expect(usersService.activateUserWithPassword).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('rejects a purpose-scoped password-reset token used as an activation code', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
        purpose: 'password_reset',
      });

      expect(await service.activate('code', 'new-password', 'visitor-1')).toBeNull();
      expect(usersService.getUserById).not.toHaveBeenCalled();
      expect(usersService.activateUserWithPassword).not.toHaveBeenCalled();
    });

    it('rejects a real forgot-signed reset token without another user lookup or session', async () => {
      const { AuthService: RealAuthService } = await vi.importActual<
        typeof import('@postmill-ai/helpers/auth/auth.service')
      >('@postmill-ai/helpers/auth/auth.service');
      process.env.JWT_SECRET = 'auth-service-spec-secret';
      authCheckerMock.signJWT.mockImplementationOnce((payload) =>
        RealAuthService.signJWT(payload)
      );
      usersService.getUserByEmail.mockResolvedValue({
        id: 'reset-user',
        email: 'reset@example.com',
        providerName: Provider.LOCAL,
        password: 'hashed-reset-password',
      });

      await service.forgot('reset@example.com');

      const emailBody = notificationService.sendEmail.mock.calls[0][2] as string;
      const resetToken = emailBody.match(/\/auth\/forgot\/([^\"]+)/)?.[1];
      expect(resetToken).toBeTruthy();

      usersService.getUserByEmail.mockClear();
      usersService.getUserById.mockResolvedValue({
        id: 'pending-user',
        email: 'pending@example.com',
        activated: false,
      });
      notificationService.sendEmail.mockClear();
      authCheckerMock.signJWT.mockClear();
      authCheckerMock.verifyJWT.mockImplementationOnce((token) =>
        RealAuthService.verifyJWT(token)
      );

      expect(await service.activate(resetToken!, 'new-password', 'visitor-1')).toBeNull();
      expect(usersService.getUserByEmail).not.toHaveBeenCalled();
      expect(usersService.getUserById).not.toHaveBeenCalled();
      expect(usersService.activateUserWithPassword).not.toHaveBeenCalled();
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('binds a pre-binding activation link to a new session', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });
      usersService.createSession.mockResolvedValue({ id: 'session-new' });

      await service.activate('code', 'new-password', 'visitor-1');

      expect(usersService.getSessionById).not.toHaveBeenCalled();
      expect(usersService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1' })
      );
      expect(authCheckerMock.signJWT.mock.calls.at(-1)[0]).toHaveProperty(
        'sid',
        'session-new'
      );
    });

    it('binds activation to a new session when the registration session was revoked', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
        sid: 'session-revoked',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });
      usersService.getSessionById.mockResolvedValue({
        id: 'session-revoked',
        userId: 'user-1',
        revokedAt: new Date(),
        expiresAt: dayjs().add(30, 'day').toDate(),
      });
      usersService.createSession.mockResolvedValue({ id: 'session-new' });

      await service.activate('code', 'new-password', 'visitor-1');

      expect(usersService.getSessionById).toHaveBeenCalledWith('session-revoked');
      expect(usersService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1' })
      );
      expect(authCheckerMock.signJWT.mock.calls.at(-1)[0]).toHaveProperty(
        'sid',
        'session-new'
      );
    });

    it('activate needs no invite and never creates or joins an org', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });

      await expect(service.activate('code', 'new-password', 'visitor-1')).resolves.toBe(
        'jwt:user-1'
      );

      expect(usersService.getUserById).toHaveBeenCalledWith('user-1');
      expect(usersService.activateUserWithPassword).toHaveBeenCalledWith(
        'user-1',
        'new-password'
      );
      expect(organizationService.createOrgAndUser).not.toHaveBeenCalled();
      expect(organizationService.createInvitedUser).not.toHaveBeenCalled();
      expect(organizationService.addUserToOrg).not.toHaveBeenCalled();
    });

    it('returns false when the account was already activated meanwhile', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({ activated: true });

      expect(await service.activate('code', 'new-password', 'visitor-1')).toBe(false);
      expect(usersService.activateUserWithPassword).not.toHaveBeenCalled();
    });

    it('returns the invalid-link result when the user was deleted after the link was sent', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'deleted-user',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue(null);

      expect(await service.activate('code', 'new-password', 'visitor-1')).toBeNull();
      expect(usersService.activateUserWithPassword).not.toHaveBeenCalled();
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });

    it('distinguishes a malformed code from an already-active account', async () => {
      authCheckerMock.verifyJWT.mockImplementation(() => {
        throw new Error('jwt malformed');
      });

      expect(await service.activate('garbage', 'new-password', 'visitor-1')).toBeNull();
      expect(usersService.getUserByEmail).not.toHaveBeenCalled();
      expect(usersService.getUserById).not.toHaveBeenCalled();
      expect(usersService.activateUserWithPassword).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('sends the welcome email and admin alert on first activation', async () => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'admin@example.com';
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });

      await service.activate('code', 'new-password', 'visitor-1');

      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'x@example.com',
        'Welcome to Postmill',
        expect.stringContaining('docs.postmill.ai/user-guide'),
        'support@postmill.ai'
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'admin@example.com',
        'New Postmill signup: x@example.com',
        expect.stringContaining('LOCAL')
      );
    });

    it('still activates when newsletter signup fails', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });
      newsletterRegister.mockRejectedValueOnce(new Error('beehiiv down'));

      await expect(service.activate('code', 'new-password', 'visitor-1')).resolves.toBe(
        'jwt:user-1'
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'x@example.com',
        'Welcome to Postmill',
        expect.any(String),
        'support@postmill.ai'
      );
    });

    it('sends no admin alert when ADMIN_NOTIFICATIONS_EMAIL is unset', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });

      await service.activate('code', 'new-password', 'visitor-1');

      const subjects = notificationService.sendEmail.mock.calls.map(
        (c) => c[0]
      );
      expect(subjects).toEqual(['x@example.com']);
    });

    it('sends no welcome/admin email on repeat activation', async () => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'admin@example.com';
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: true,
        email: 'x@example.com',
        purpose: 'activation',
      });

      await service.activate('code', 'new-password', 'visitor-1');

      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });

    it('runs first-activation side effects once for overlapping activations', async () => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'admin@example.com';
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({
        id: 'user-1',
        activated: false,
      });
      const track = vi.spyOn(service as any, '_track').mockResolvedValue(undefined);
      let completeFirstUpdate!: (flipped: boolean) => void;
      const firstUpdate = new Promise<boolean>((resolve) => {
        completeFirstUpdate = resolve;
      });
      usersService.activateUserWithPassword
        .mockImplementationOnce(() => firstUpdate)
        .mockResolvedValueOnce(false);

      const first = service.activate('code', 'new-password', 'visitor-1');
      const second = service.activate('code', 'new-password', 'visitor-1');
      await vi.waitFor(() => {
        expect(usersService.activateUserWithPassword).toHaveBeenCalledTimes(2);
      });
      completeFirstUpdate(true);

      await expect(first).resolves.toBe('jwt:user-1');
      await expect(second).resolves.toBe(false);
      expect(track).toHaveBeenCalledTimes(1);
      expect(newsletterRegister).toHaveBeenCalledTimes(1);
      expect(newsletterRegister).toHaveBeenCalledWith('x@example.com');
      expect(notificationService.sendEmail).toHaveBeenCalledTimes(2);
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'x@example.com',
        'Welcome to Postmill',
        expect.any(String),
        'support@postmill.ai'
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'admin@example.com',
        'New Postmill signup: x@example.com',
        expect.any(String)
      );
    });

    it('a mail failure does not break activation', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        activated: false,
        email: 'x@example.com',
      });
      usersService.getUserById.mockResolvedValue({ id: 'user-1', activated: false });
      notificationService.sendEmail.mockRejectedValue(new Error('smtp down'));

      const result = await service.activate('code', 'new-password', 'visitor-1');

      expect(result).toBe('jwt:user-1');
      expect(usersService.activateUserWithPassword).toHaveBeenCalledWith(
        'user-1',
        'new-password'
      );
    });
  });

  describe('resendActivationEmail', () => {
    it('returns the same success for an unknown user and sends nothing', async () => {
      usersService.getUserByEmail.mockResolvedValue(null);

      expect(await service.resendActivationEmail('x@example.com')).toBe(true);
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });

    it('returns the same success for an already activated account and sends nothing', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'x@example.com',
        activated: true,
      });

      expect(await service.resendActivationEmail('x@example.com')).toBe(true);
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });

    it('re-sends the activation email for a pending account', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'x@example.com',
        activated: false,
      });

      expect(await service.resendActivationEmail('x@example.com')).toBe(true);
      expect(authCheckerMock.signPurposeJWT).toHaveBeenCalledWith(
        'activation',
        expect.objectContaining({
          id: 'user-1',
          email: 'x@example.com',
          activated: false,
          sid: 'session-1',
        }),
        '7d'
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'x@example.com',
        'Activate your account',
        expect.stringContaining('jwt:user-1')
      );
    });

    it('returns the same result for unknown, pending and activated emails', async () => {
      const cases = [
        { user: null, sendsMail: false },
        { user: { id: 'user-1', email: 'x@example.com', activated: false }, sendsMail: true },
        { user: { id: 'user-2', email: 'y@example.com', activated: true }, sendsMail: false },
      ];

      const results: unknown[] = [];
      for (const testCase of cases) {
        usersService.getUserByEmail.mockResolvedValue(testCase.user);
        notificationService.sendEmail.mockClear();
        results.push(await service.resendActivationEmail('x@example.com'));
        expect(notificationService.sendEmail).toHaveBeenCalledTimes(
          testCase.sendsMail ? 1 : 0
        );
      }

      expect(new Set(results).size).toBe(1);
    });

    it('resolves without waiting for the activation email enqueue', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'x@example.com',
        activated: false,
      });
      // Never settles: awaiting the enqueue would hang this request, making a
      // pending account measurably slower than an unknown one.
      notificationService.sendEmail.mockReturnValue(new Promise(() => {}));

      expect(await service.resendActivationEmail('x@example.com')).toBe(true);
      expect(notificationService.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('resolves success when the activation email enqueue fails', async () => {
      usersService.getUserByEmail.mockResolvedValue({
        id: 'user-1',
        email: 'x@example.com',
        activated: false,
      });
      notificationService.sendEmail.mockRejectedValue(new Error('inngest down'));

      expect(await service.resendActivationEmail('x@example.com')).toBe(true);
      expect(notificationService.sendEmail).toHaveBeenCalledTimes(1);
    });
  });

  // ── OAuth helpers ──

  describe('oauthLink / checkExists', () => {
    const stateFor = (provider: string) =>
      `postmill:${provider.toLowerCase()}:abcdefghijklmnop`;

    it('oauthLink delegates to the provider', () => {
      providerInstance.generateLink.mockReturnValue('https://gh.example.com/auth');
      expect(service.oauthLink('GITHUB', { state: 's' })).toBe(
        'https://gh.example.com/auth'
      );
      expect(providerInstance.generateLink).toHaveBeenCalledWith({ state: 's' });
    });

    it('checkExists rejects an invalid provider user', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue(null);

      await expect(service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'), stateFor('GITHUB'))).rejects.toThrow(
        'Invalid user'
      );
    });

    it('checkExists returns a jwt for an existing account', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });

      const result = await service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'), stateFor('GITHUB'));
      expect(result).toMatchObject({
        jwt: 'jwt:user-1',
        userId: 'user-1',
        addedOrg: false,
      });
    });

    it('checkExists upgrades an existing account when the provider asserts a verified matching address', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'Gh@Example.com',
        emailVerified: true,
      });
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        email: 'gh@example.com',
        emailVerified: false,
        activated: true,
      });
      usersService.verifyUserEmail.mockResolvedValue({
        id: 'user-1',
        email: 'gh@example.com',
        emailVerified: true,
      });

      expect(await service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'), stateFor('GITHUB'))).toMatchObject({
        jwt: 'jwt:user-1',
        userId: 'user-1',
      });
      expect(usersService.verifyUserEmail).toHaveBeenCalledWith('user-1');
    });

    it('checkExists never upgrades an existing account from a different or unverified address', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'attacker@example.com',
        emailVerified: true,
      });
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        email: 'victim@example.com',
        emailVerified: false,
        activated: true,
      });

      await service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'), stateFor('GITHUB'));

      expect(usersService.verifyUserEmail).not.toHaveBeenCalled();

      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'victim@example.com',
        emailVerified: false,
      });

      await service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'), stateFor('GITHUB'));

      expect(usersService.verifyUserEmail).not.toHaveBeenCalled();
    });

    it('checkExists rejects a deactivated existing account', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        activated: false,
      });

      await expect(
        service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'), stateFor('GITHUB'))
      ).rejects.toMatchObject({
        message: 'User is not activated',
      });
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
      expect(usersService.createSession).not.toHaveBeenCalled();
    });


    it('checkExists joins the inviting org for an existing invited account', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      organizationService.addUserToOrg.mockResolvedValue({
        organizationId: 'org-1',
      });

      const result = await service.checkExists(
        'GITHUB',
        'code',
        undefined,
        stateFor('GITHUB'),
        stateFor('GITHUB'),
        {
          id: 'invite-1',
          orgId: 'org-1',
          role: 'USER',
        }
      );
      expect(result).toMatchObject({
        jwt: 'jwt:user-1',
        userId: 'user-1',
        addedOrg: { organizationId: 'org-1' },
      });
      expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
      expect(authCheckerMock.signJWT).toHaveBeenCalledWith(
        expect.objectContaining({ sid: 'session-1' })
      );
      expect(organizationService.addUserToOrg).toHaveBeenCalledWith(
        'user-1',
        'invite-1',
        'org-1',
        'USER',
        undefined
      );
    });

    it('checkExists still signs in when the invite join throws', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      organizationService.addUserToOrg.mockRejectedValue(
        new BadRequestException('Role not found in organization')
      );

      const result = await service.checkExists(
        'GITHUB',
        'code',
        undefined,
        stateFor('GITHUB'),
        stateFor('GITHUB'),
        {
          id: 'invite-1',
          orgId: 'org-1',
          role: 'USER',
        }
      );
      expect(result).toMatchObject({
        jwt: 'jwt:user-1',
        userId: 'user-1',
        addedOrg: false,
      });
      expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
      expect(authCheckerMock.signJWT).toHaveBeenCalledWith(
        expect.objectContaining({ sid: 'session-1' })
      );
      // A deleted role/org has no stable reason code — only a refused join does.
      expect(
        organizationService.getInviteJoinFailureReason
      ).not.toHaveBeenCalled();
    });

    it('checkExists returns why an invite could not be joined', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      organizationService.addUserToOrg.mockResolvedValue(false);
      organizationService.getInviteJoinFailureReason.mockResolvedValue(
        'invitation_already_used'
      );

      expect(
        await service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'), stateFor('GITHUB'), {
          id: 'invite-1',
          orgId: 'org-1',
          role: 'USER',
        })
      ).toEqual({
        jwt: 'jwt:user-1',
        refreshToken: expect.stringMatching(/^[0-9a-f]{128}$/),
        userId: 'user-1',
        addedOrg: false,
        inviteError: 'invitation_already_used',
      });
      expect(
        organizationService.getInviteJoinFailureReason
      ).toHaveBeenCalledWith('invite-1', 'org-1');
    });

    it('checkExists consumes a single-use credential before signing the session', async () => {
      providerInstance.getToken.mockResolvedValue('wallet-payload');
      providerInstance.getUser.mockResolvedValue({ id: 'wallet_pk' });
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        activated: true,
      });

      await service.checkExists('WALLET', 'code');

      expect(providerInstance.consumeToken).toHaveBeenCalledWith(
        'wallet-payload'
      );
      expect(authCheckerMock.signJWT).toHaveBeenCalled();
    });

    it('checkExists rejects a replayed wallet payload with a recoverable 400 and no jwt', async () => {
      providerInstance.getToken.mockResolvedValue('wallet-payload');
      providerInstance.getUser.mockResolvedValue({ id: 'wallet_pk' });
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        activated: true,
      });
      providerInstance.consumeToken.mockRejectedValueOnce(
        new Error('Wallet login challenge was already used or expired')
      );

      await expect(service.checkExists('WALLET', 'code')).rejects.toMatchObject({
        response: {
          message:
            'Sign-in could not be completed. Please restart the sign-in and try again.',
        },
        status: 400,
      });
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('checkExists burns the credential before issuing a ticket when the account is new', async () => {
      providerInstance.getToken.mockResolvedValue('wallet-payload');
      providerInstance.getUser.mockResolvedValue({
        id: 'wallet_pk',
        email: 'wallet_pk',
      });
      usersService.getUserByProvider.mockResolvedValue(null);

      const result = (await service.checkExists('WALLET', 'code')) as {
        token?: string;
        userId?: string;
      };

      expect(result.userId).toBeUndefined();
      expect(providerInstance.consumeToken).toHaveBeenCalledWith(
        'wallet-payload'
      );
      expect(result.token).not.toBe('wallet-payload');
    });

    it('checkExists turns an undecodable wallet callback into a 400, not a 500 (KAN-1349)', async () => {
      const redis = {
        set: vi.fn().mockResolvedValue('OK'),
        get: vi.fn().mockResolvedValue(null),
        getdel: vi.fn().mockResolvedValue(null),
      };
      providerManager.getProvider.mockReturnValue(
        walletProviderModules[0].create({ extras: { redis } } as any)
      );

      await expect(service.checkExists('WALLET', 'abc')).rejects.toMatchObject({
        status: 400,
      });
      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it.each([
      ['non-base64 garbage', '%%%'],
      ['base64 that is not JSON', Buffer.from('not json').toString('base64')],
      ['JSON null', Buffer.from('null').toString('base64')],
    ])(
      'checkExists turns a malformed WALLET callback (%s) into a 400, not a 500 (KAN-1629)',
      async (_label, code) => {
        const redis = {
          set: vi.fn().mockResolvedValue('OK'),
          get: vi.fn().mockResolvedValue(null),
          getdel: vi.fn().mockResolvedValue(null),
        };
        providerManager.getProvider.mockReturnValue(
          walletProviderModules[0].create({ extras: { redis } } as any)
        );

        await expect(
          service.checkExists('WALLET', code)
        ).rejects.toMatchObject({
          status: 400,
          response: {
            message:
              'Sign-in could not be completed. Please restart the sign-in and try again.',
          },
        });
        expect(redis.get).not.toHaveBeenCalled();
        expect(usersService.getUserByProvider).not.toHaveBeenCalled();
        expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
      }
    );

    it('checkExists verifies a valid WALLET callback through the real adapter, burns the challenge, and returns a login ticket', async () => {
      const keyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
      const publicKey = bs58.encode(keyPair.publicKey);
      const challenge = 'wallet-challenge-valid';
      const redisValues = new Map<string, string>([
        [`wallet:${publicKey}:${challenge}`, challenge],
      ]);
      const redis = {
        get: vi.fn(async (key: string) => redisValues.get(key) ?? null),
        getdel: vi.fn(async (key: string) => {
          const value = redisValues.get(key) ?? null;
          redisValues.delete(key);
          return value;
        }),
        set: vi.fn().mockResolvedValue('OK'),
      };
      providerManager.getProvider.mockReturnValue(
        walletProviderModules[0].create({ extras: { redis } } as any)
      );
      const signature = nacl.sign.detached(
        new TextEncoder().encode(challenge),
        keyPair.secretKey
      );
      const providerToken = Buffer.from(
        JSON.stringify({
          publicKey,
          challenge,
          signature: Buffer.from(signature).toString('hex'),
        })
      ).toString('base64');
      usersService.getUserByProvider.mockResolvedValue(null);
      organizationService.createOrgAndUser.mockResolvedValue({
        id: 'org-2',
        users: [{ user: { id: 'user-2', email: `wallet_${publicKey}` } }],
      });

      const check = (await service.checkExists('WALLET', providerToken)) as {
        token?: string;
        userId?: string;
      };

      expect(check.userId).toBeUndefined();
      expect(check.token).not.toBe(providerToken);
      expect(redis.getdel).toHaveBeenCalledWith(
        `wallet:${publicKey}:${challenge}`
      );
      expect(redisValues.has(`wallet:${publicKey}:${challenge}`)).toBe(false);

      const result = await service.routeAuth(
        Provider.WALLET,
        makeRegisterBody({ providerToken: check.token }),
        'ip',
        'ua'
      );

      expect(result.jwt).toBe('jwt:user-2');
      expect(organizationService.createOrgAndUser).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: Provider.WALLET,
          providerId: `wallet_${publicKey}`,
        }),
        'ip',
        'ua',
        expect.anything()
      );
    });

    it('checkExists signs in a valid WALLET callback through the real adapter', async () => {
      const keyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(8));
      const publicKey = bs58.encode(keyPair.publicKey);
      const challenge = 'wallet-challenge-login';
      const redisValues = new Map<string, string>([
        [`wallet:${publicKey}:${challenge}`, challenge],
      ]);
      const redis = {
        get: vi.fn(async (key: string) => redisValues.get(key) ?? null),
        getdel: vi.fn(async (key: string) => {
          const value = redisValues.get(key) ?? null;
          redisValues.delete(key);
          return value;
        }),
        set: vi.fn().mockResolvedValue('OK'),
      };
      providerManager.getProvider.mockReturnValue(
        walletProviderModules[0].create({ extras: { redis } } as any)
      );
      const signature = nacl.sign.detached(
        new TextEncoder().encode(challenge),
        keyPair.secretKey
      );
      const providerToken = Buffer.from(
        JSON.stringify({
          publicKey,
          challenge,
          signature: Buffer.from(signature).toString('hex'),
        })
      ).toString('base64');
      usersService.getUserByProvider.mockResolvedValue({
        id: 'user-1',
        activated: true,
      });

      const result = await service.checkExists('WALLET', providerToken);

      expect(usersService.getUserByProvider).toHaveBeenCalledWith(
        `wallet_${publicKey}`,
        Provider.WALLET
      );
      expect(result).toMatchObject({ jwt: 'jwt:user-1', userId: 'user-1' });
      expect(redisValues.has(`wallet:${publicKey}:${challenge}`)).toBe(false);
    });

    it('checkExists returns a recoverable 400 when the provider yields no token (consumed or expired wallet challenge)', async () => {
      providerInstance.getToken.mockResolvedValue('');

      await expect(service.checkExists('WALLET', 'code')).rejects.toBeInstanceOf(
        BadRequestException
      );
      expect(providerInstance.getUser).not.toHaveBeenCalled();
      expect(providerInstance.consumeToken).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('checkExists returns a signed provider login ticket when no account exists yet', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({
        id: 'gh-1',
        email: 'gh@example.com',
      });
      usersService.getUserByProvider.mockResolvedValue(null);

      const result = (await service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'), stateFor('GITHUB'))) as {
        token?: string;
        userId?: string;
      };

      expect(result.userId).toBeUndefined();
      expect(result.token).not.toBe('token-1');
      const payload = jwt.verify(
        result.token!,
        process.env.JWT_SECRET!
      ) as jwt.JwtPayload;
      expect(payload).toMatchObject({
        purpose: 'provider-login',
        provider: 'GITHUB',
        providerId: 'gh-1',
        email: 'gh@example.com',
      });
    });

    it('checkExists rejects a callback with no browser-bound state cookie before exchanging the code', async () => {
      await expect(
        service.checkExists('GITHUB', 'code', undefined, stateFor('GITHUB'))
      ).rejects.toMatchObject({
        response: {
          message:
            'Sign-in could not be completed. Please restart the sign-in and try again.',
        },
        status: 400,
      });
      expect(providerInstance.getToken).not.toHaveBeenCalled();
      expect(providerInstance.getUser).not.toHaveBeenCalled();
    });

    it('checkExists accepts the legacy cookieless native exchange via the server state claim', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'gh-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      const state = stateFor('GITHUB');

      const result = await service.checkExists(
        'GITHUB',
        'code',
        undefined,
        state,
        undefined,
        undefined,
        '',
        '',
        { legacyNative: true }
      );

      expect(result).toMatchObject({ jwt: 'jwt:user-1', userId: 'user-1' });
      expect(providerInstance.getToken).toHaveBeenCalledWith('code', undefined, state);
    });

    it('checkExists rejects the legacy cookieless native exchange without a state', async () => {
      await expect(
        service.checkExists(
          'GITHUB',
          'code',
          undefined,
          undefined,
          undefined,
          undefined,
          '',
          '',
          { legacyNative: true }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getToken).not.toHaveBeenCalled();
    });

    it('checkExists requires a PKCE verifier on the versioned native exchange', async () => {
      await expect(
        service.checkExists(
          'GITHUB',
          'code',
          undefined,
          stateFor('GITHUB'),
          undefined,
          undefined,
          '',
          '',
          { native: true }
        )
      ).rejects.toMatchObject({
        response: {
          message:
            'Sign-in could not be completed. Please restart the sign-in and try again.',
        },
        status: 400,
      });
      expect(providerInstance.getToken).not.toHaveBeenCalled();
    });

    it('checkExists verifies a native PKCE verifier once and exchanges cookielessly', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'google-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      const state = stateFor('GOOGLE');
      const verifier = 'verifier-'.padEnd(64, 'a');
      const challenge = crypto
        .createHash('sha256')
        .update(verifier)
        .digest('base64url');
      await service.storeNativeOAuthPkce('GOOGLE', state, challenge);

      const result = await service.checkExists(
        'GOOGLE',
        'code',
        undefined,
        state,
        undefined,
        undefined,
        '',
        '',
        { native: true, codeVerifier: verifier }
      );

      expect(result).toMatchObject({ jwt: 'jwt:user-1', userId: 'user-1' });
      expect(providerInstance.getToken).toHaveBeenCalledWith('code', undefined, state);

      // The challenge was cleared after the successful exchange, so replaying
      // it cannot pass the PKCE check again.
      await expect(
        service.checkExists(
          'GOOGLE',
          'code',
          undefined,
          state,
          undefined,
          undefined,
          '',
          '',
          { native: true, codeVerifier: verifier }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('checkExists rejects a wrong native PKCE verifier before exchanging the code', async () => {
      const state = stateFor('GOOGLE');
      const verifier = 'verifier-'.padEnd(64, 'a');
      await service.storeNativeOAuthPkce(
        'GOOGLE',
        state,
        crypto.createHash('sha256').update(verifier).digest('base64url')
      );

      await expect(
        service.checkExists(
          'GOOGLE',
          'code',
          undefined,
          state,
          undefined,
          undefined,
          '',
          '',
          { native: true, codeVerifier: 'wrong-'.padEnd(64, 'b') }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getToken).not.toHaveBeenCalled();
    });

    it('checkExists never downgrades a PKCE-bound state to the legacy native claim', async () => {
      const state = stateFor('GOOGLE');
      await service.storeNativeOAuthPkce(
        'GOOGLE',
        state,
        'a'.repeat(43)
      );

      await expect(
        service.checkExists(
          'GOOGLE',
          'code',
          undefined,
          state,
          undefined,
          undefined,
          '',
          '',
          { native: true, legacyNative: true }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getToken).not.toHaveBeenCalled();
    });

    it('checkExists requires the PKCE verifier even when the state cookie matches', async () => {
      const state = stateFor('GOOGLE');
      const verifier = 'verifier-'.padEnd(64, 'a');
      await service.storeNativeOAuthPkce(
        'GOOGLE',
        state,
        crypto.createHash('sha256').update(verifier).digest('base64url')
      );

      await expect(
        service.checkExists(
          'GOOGLE',
          'code',
          undefined,
          state,
          state,
          undefined,
          '',
          '',
          { native: true }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getToken).not.toHaveBeenCalled();
    });

    it('checkExists rejects a PKCE-bound state with a wrong verifier even when the cookie matches', async () => {
      const state = stateFor('GOOGLE');
      const verifier = 'verifier-'.padEnd(64, 'a');
      await service.storeNativeOAuthPkce(
        'GOOGLE',
        state,
        crypto.createHash('sha256').update(verifier).digest('base64url')
      );

      await expect(
        service.checkExists(
          'GOOGLE',
          'code',
          undefined,
          state,
          state,
          undefined,
          '',
          '',
          { native: true, codeVerifier: 'wrong-'.padEnd(64, 'b') }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getToken).not.toHaveBeenCalled();
    });

    it('checkExists does not let a matching cookie downgrade a PKCE-bound state to the legacy native path', async () => {
      const state = stateFor('GOOGLE');
      await service.storeNativeOAuthPkce('GOOGLE', state, 'a'.repeat(43));

      await expect(
        service.checkExists(
          'GOOGLE',
          'code',
          undefined,
          state,
          state,
          undefined,
          '',
          '',
          { legacyNative: true }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getToken).not.toHaveBeenCalled();
    });

    it('checkExists completes a PKCE-bound exchange with a matching cookie once the verifier is correct', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'google-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });
      const state = stateFor('GOOGLE');
      const verifier = 'verifier-'.padEnd(64, 'a');
      await service.storeNativeOAuthPkce(
        'GOOGLE',
        state,
        crypto.createHash('sha256').update(verifier).digest('base64url')
      );

      const result = await service.checkExists(
        'GOOGLE',
        'code',
        undefined,
        state,
        state,
        undefined,
        '',
        '',
        { native: true, codeVerifier: verifier }
      );

      expect(result).toMatchObject({ jwt: 'jwt:user-1', userId: 'user-1' });
      expect(providerInstance.getToken).toHaveBeenCalledWith('code', undefined, state);
    });

    it('checkExists rejects a state that belongs to a different browser', async () => {
      const state = stateFor('GITHUB');

      await expect(
        service.checkExists(
          'GITHUB',
          'code',
          undefined,
          state,
          stateFor('GENERIC')
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getToken).not.toHaveBeenCalled();
    });

    it('checkExists turns a missing, forged or reused adapter state into the same recoverable 400', async () => {
      providerInstance.getToken.mockRejectedValue(
        new OAuthLoginStateError('GitHub login state is missing — restart the login')
      );

      await expect(
        service.checkExists(
          'GITHUB',
          'code',
          undefined,
          stateFor('GITHUB'),
          stateFor('GITHUB')
        )
      ).rejects.toMatchObject({
        response: {
          message:
            'Sign-in could not be completed. Please restart the sign-in and try again.',
        },
        status: 400,
      });
      await expect(
        service.checkExists(
          'GITHUB',
          'code',
          undefined,
          stateFor('GITHUB'),
          stateFor('GITHUB')
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getUser).not.toHaveBeenCalled();
    });

    it('checkExists passes the callback state through to getToken (X binds its PKCE verifier to it)', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'x-1' });
      usersService.getUserByProvider.mockResolvedValue({ id: 'user-1', activated: true });

      await service.checkExists('X', 'code', undefined, 'login.nonce-123', 'login.nonce-123');

      expect(providerInstance.getToken).toHaveBeenCalledWith(
        'code',
        undefined,
        'login.nonce-123'
      );
    });

    it('checkExists turns a rejected authorization code into a recoverable 400', async () => {
      providerInstance.getToken.mockRejectedValue(new Error('invalid_grant'));
      providerInstance.getToken.mockRejectedValueOnce(
        Object.assign(new Error('Token exchange failed'), {
          response: { data: { error: 'invalid_grant' } },
        })
      );

      await expect(service.checkExists('GOOGLE', 'expired-code', undefined, stateFor('GOOGLE'), stateFor('GOOGLE'))).rejects.toMatchObject({
        response: { message: 'Sign-in could not be completed. Please restart the sign-in and try again.' },
        status: 400,
      });
      await expect(service.checkExists('GOOGLE', 'expired-code', undefined, stateFor('GOOGLE'), stateFor('GOOGLE'))).rejects.toBeInstanceOf(
        BadRequestException
      );
      expect(providerInstance.getUser).not.toHaveBeenCalled();
    });

    it('checkExists turns a missing, forged or reused login state into the same recoverable 400', async () => {
      providerInstance.getToken.mockRejectedValue(
        new OAuthLoginStateError('GitHub login state is missing — restart the login')
      );

      await expect(
        service.checkExists('GITHUB', 'code', undefined, 'postmill:github:forged', 'postmill:github:forged')
      ).rejects.toMatchObject({
        response: {
          message:
            'Sign-in could not be completed. Please restart the sign-in and try again.',
        },
        status: 400,
      });
      await expect(
        service.checkExists('GITHUB', 'code', undefined, 'postmill:github:forged', 'postmill:github:forged')
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(providerInstance.getUser).not.toHaveBeenCalled();
    });

    it('checkExists preserves unrelated token-exchange failures', async () => {
      const failure = new Error('Google token endpoint unavailable');
      providerInstance.getToken.mockRejectedValue(failure);

      await expect(service.checkExists('GOOGLE', 'code', undefined, stateFor('GOOGLE'), stateFor('GOOGLE'))).rejects.toBe(failure);
      expect(providerInstance.getUser).not.toHaveBeenCalled();
    });

    it('checkExists refuses an empty provider token before any account lookup (KAN-1332)', async () => {
      // Farcaster's /exists path used to reach getUser('') → getUserByProvider('').
      providerInstance.getToken.mockResolvedValue('');

      await expect(service.checkExists('FARCASTER', 'code')).rejects.toBeInstanceOf(
        BadRequestException
      );

      expect(providerInstance.getUser).not.toHaveBeenCalled();
      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it('checkExists turns an undecodable Farcaster callback into a 400, not a 500 (KAN-1522)', async () => {
      const originalKey = process.env.NEYNAR_SECRET_KEY;
      process.env.NEYNAR_SECRET_KEY = 'neynar-test-key';
      try {
        providerManager.getProvider.mockReturnValue(
          wrapcastAuthModule.create({ extras: {} } as never)
        );

        await expect(
          service.checkExists('FARCASTER', 'bnVsbA==')
        ).rejects.toMatchObject({ status: 400 });
        await expect(
          service.checkExists('FARCASTER', '%%%')
        ).rejects.toMatchObject({ status: 400 });

        expect(usersService.getUserByProvider).not.toHaveBeenCalled();
        expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
      } finally {
        if (originalKey === undefined) delete process.env.NEYNAR_SECRET_KEY;
        else process.env.NEYNAR_SECRET_KEY = originalKey;
      }
    });

    it.each([
      '00000000-0000-4000-8000-000000000000',
      'not-a-uuid',
    ])(
      'checkExists turns an unknown Farcaster signer %j into a 400, not a 500 (KAN-1602)',
      async (signerUuid) => {
        const originalKey = process.env.NEYNAR_SECRET_KEY;
        process.env.NEYNAR_SECRET_KEY = 'neynar-test-key';
        try {
          providerManager.getProvider.mockReturnValue(
            wrapcastAuthModule.create({ extras: {} } as never)
          );
          lookupSigner.mockRejectedValueOnce(
            Object.assign(new Error('Signer not found'), {
              response: { status: 404 },
            })
          );

          await expect(
            service.checkExists(
              'FARCASTER',
              Buffer.from(
                JSON.stringify({ fid: 1, signer_uuid: signerUuid })
              ).toString('base64')
            )
          ).rejects.toMatchObject({ status: 400 });

          expect(usersService.getUserByProvider).not.toHaveBeenCalled();
          expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
        } finally {
          if (originalKey === undefined) delete process.env.NEYNAR_SECRET_KEY;
          else process.env.NEYNAR_SECRET_KEY = originalKey;
        }
      }
    );

    it('checkExists refuses an empty provider identity before any account lookup', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: '', email: '' });

      await expect(service.checkExists('FARCASTER', 'code')).rejects.toBeInstanceOf(
        BadRequestException
      );

      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
      expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
    });

    it.each(['undefined', 'null', ' undefined '])(
      'checkExists rejects the stringified missing provider identity %j before any lookup (KAN-1511)',
      async (id) => {
        providerInstance.getToken.mockResolvedValue('token-1');
        providerInstance.getUser.mockResolvedValue({
          id,
          email: `fb_${id}@facebook.login.postmill.local`,
        });
        usersService.getUserByProvider.mockResolvedValue({ id: 'user-1' });

        await expect(service.checkExists('FACEBOOK', 'code', undefined, stateFor('FACEBOOK'), stateFor('FACEBOOK'))).rejects.toBeInstanceOf(
          BadRequestException
        );

        expect(usersService.getUserByProvider).not.toHaveBeenCalled();
        expect(authCheckerMock.signJWT).not.toHaveBeenCalled();
      }
    );

    it('checkExists rejects a non-string provider identity instead of throwing a TypeError', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({
        id: 123,
        email: 'fb_123@facebook.login.postmill.local',
      });

      await expect(service.checkExists('FACEBOOK', 'code', undefined, stateFor('FACEBOOK'), stateFor('FACEBOOK'))).rejects.toBeInstanceOf(
        BadRequestException
      );

      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
    });

    it('checkExists refuses an unconfigured provider before any lookup', async () => {
      providerManager.isConfigured.mockResolvedValue(false);

      await expect(service.checkExists('FARCASTER', 'code')).rejects.toBeInstanceOf(
        BadRequestException
      );

      expect(providerManager.getProvider).not.toHaveBeenCalled();
      expect(providerInstance.getToken).not.toHaveBeenCalled();
      expect(usersService.getUserByProvider).not.toHaveBeenCalled();
    });

    it('checkExists flags emailRequired when the provider user has no email', async () => {
      providerInstance.getToken.mockResolvedValue('token-1');
      providerInstance.getUser.mockResolvedValue({ id: 'apple-1' });
      usersService.getUserByProvider.mockResolvedValue(null);

      const result = (await service.checkExists('APPLE', 'code', undefined, stateFor('APPLE'), stateFor('APPLE'))) as {
        token?: string;
        userId?: string;
        emailRequired?: boolean;
      };

      expect(result).toMatchObject({ userId: undefined, emailRequired: true });
      expect(result.token).not.toBe('token-1');
      expect(result.token?.split('.')).toHaveLength(3);
    });
  });

  describe('email verification (re-verification flow)', () => {
    const preUpgradeLocal = {
      id: 'user-1',
      email: 'jane@acme.com',
      providerName: Provider.LOCAL,
      activated: true,
      emailVerified: false,
    };

    it('lets a pre-upgrade activated LOCAL user become verified through the emailed link', async () => {
      const { AuthService: RealAuthService } = await vi.importActual<
        typeof import('@postmill-ai/helpers/auth/auth.service')
      >('@postmill-ai/helpers/auth/auth.service');
      const originalSign = authCheckerMock.signPurposeJWT.getMockImplementation();
      const originalVerify = authCheckerMock.verifyJWT.getMockImplementation();
      process.env.JWT_SECRET = 'auth-service-spec-secret';
      authCheckerMock.signPurposeJWT.mockImplementation((purpose, payload, expiresIn) =>
        RealAuthService.signPurposeJWT(purpose as never, payload, expiresIn)
      );
      authCheckerMock.verifyJWT.mockImplementation((token) =>
        RealAuthService.verifyJWT(token)
      );

      try {
        usersService.getUserById.mockResolvedValue(preUpgradeLocal);

        await expect(
          service.requestEmailVerification(preUpgradeLocal)
        ).resolves.toEqual({ sent: true });
        expect(authCheckerMock.signPurposeJWT).toHaveBeenCalledWith(
          'email_verification',
          { id: 'user-1', email: 'jane@acme.com' },
          '24h'
        );
        expect(notificationService.sendEmail).toHaveBeenCalledWith(
          'jane@acme.com',
          'Verify your email address',
          expect.stringContaining('/auth/verify-email/')
        );

        const html = notificationService.sendEmail.mock.calls.at(-1)![2] as string;
        const token = html.match(/\/auth\/verify-email\/([^"]+)/)?.[1];
        expect(token).toBeTruthy();

        await expect(service.verifyEmail(token!)).resolves.toBe(true);
        expect(usersService.verifyUserEmail).toHaveBeenCalledWith('user-1');
      } finally {
        if (originalSign) {
          authCheckerMock.signPurposeJWT.mockImplementation(originalSign);
        } else {
          authCheckerMock.signPurposeJWT.mockReset();
        }
        if (originalVerify) {
          authCheckerMock.verifyJWT.mockImplementation(originalVerify);
        } else {
          authCheckerMock.verifyJWT.mockReset();
        }
      }
    });

    it('does not re-send for an already verified account', async () => {
      await expect(
        service.requestEmailVerification({ ...preUpgradeLocal, emailVerified: true })
      ).resolves.toEqual({ sent: false, alreadyVerified: true });
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });

    it('refuses placeholder addresses and disabled email delivery', async () => {
      await expect(
        service.requestEmailVerification({
          ...preUpgradeLocal,
          email: 'wallet_abc123',
        })
      ).rejects.toBeInstanceOf(BadRequestException);

      notificationService.hasEmailProvider.mockReturnValue(false);
      await expect(
        service.requestEmailVerification(preUpgradeLocal)
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(notificationService.sendEmail).not.toHaveBeenCalled();
    });

    it('rejects malformed, wrong-purpose, wrong-address and placeholder links', async () => {
      authCheckerMock.verifyJWT.mockImplementation(() => {
        throw new Error('bad signature');
      });
      await expect(service.verifyEmail('garbage')).resolves.toBe(false);

      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        email: 'jane@acme.com',
        purpose: 'activation',
      });
      await expect(service.verifyEmail('token')).resolves.toBe(false);

      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        email: 'jane@acme.com',
        purpose: 'email_verification',
      });
      usersService.getUserById.mockResolvedValue({
        ...preUpgradeLocal,
        email: 'other@acme.com',
      });
      await expect(service.verifyEmail('token')).resolves.toBe(false);

      usersService.getUserById.mockResolvedValue({
        ...preUpgradeLocal,
        email: 'wallet_abc123',
      });
      await expect(service.verifyEmail('token')).resolves.toBe(false);

      usersService.getUserById.mockResolvedValue(null);
      await expect(service.verifyEmail('token')).resolves.toBe(false);
      expect(usersService.verifyUserEmail).not.toHaveBeenCalled();
    });

    it('is idempotent once the address is already verified', async () => {
      authCheckerMock.verifyJWT.mockReturnValue({
        id: 'user-1',
        email: 'JANE@acme.com',
        purpose: 'email_verification',
      });
      usersService.getUserById.mockResolvedValue({
        ...preUpgradeLocal,
        emailVerified: true,
      });

      await expect(service.verifyEmail('token')).resolves.toBe(true);
      expect(usersService.verifyUserEmail).not.toHaveBeenCalled();
    });
  });
});
