import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import { OAuthService } from './oauth.service';

const sha256Lookup = (value: string) =>
  `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;

const s256Challenge = (verifier: string) =>
  crypto.createHash('sha256').update(verifier).digest('base64url').replace(/=+$/, '');

describe('OAuthService (v1.0.0 — mandatory PKCE, sha256-only lookups)', () => {
  let repository: any;
  let files: any;
  let service: OAuthService;

  beforeEach(() => {
    repository = {
      createAuthorization: vi.fn().mockResolvedValue({}),
      getAppByClientId: vi.fn(),
      findByCode: vi.fn(),
      exchangeCodeForToken: vi.fn().mockResolvedValue({
        count: 1,
        organizationId: 'org-1',
        organization: { paymentId: 'cus-1' },
      }),
      findByRefreshToken: vi.fn(),
      findByPreviousRefreshToken: vi.fn(),
      updateTokens: vi.fn().mockResolvedValue({ count: 1 }),
      revokeAuthorization: vi.fn().mockResolvedValue({}),
      findByAccessToken: vi.fn(),
    };
    files = { assertFileAvailable: vi.fn().mockResolvedValue(undefined) };
    service = new OAuthService(repository, files);
  });

  describe('OAuth app picture ownership', () => {
    it('validates a new app picture in the active organization', async () => {
      repository.getAppByOrgId = vi.fn().mockResolvedValue(null);
      repository.createApp = vi.fn().mockResolvedValue({ id: 'app-1' });
      const dto = { name: 'App', redirectUrl: 'https://example.com/cb', pictureId: 'file-1' };

      await service.createApp('org-1', dto);

      expect(files.assertFileAvailable).toHaveBeenCalledWith('org-1', 'file-1');
      expect(repository.createApp).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ pictureId: 'file-1' }),
      );
    });

    it('validates an updated app picture before mutation', async () => {
      repository.updateApp = vi.fn().mockResolvedValue({ id: 'app-1' });

      await service.updateApp('org-1', { pictureId: 'file-1' });

      expect(files.assertFileAvailable).toHaveBeenCalledWith('org-1', 'file-1');
      expect(repository.updateApp).toHaveBeenCalledWith('org-1', { pictureId: 'file-1' });
    });

    it('does not mutate an app when picture validation fails', async () => {
      repository.updateApp = vi.fn();
      files.assertFileAvailable.mockRejectedValue(new Error('File not found'));

      await expect(service.updateApp('org-1', { pictureId: 'file-2' })).rejects.toThrow(
        'File not found',
      );
      expect(repository.updateApp).not.toHaveBeenCalled();
    });
  });

  describe('getOrgByOAuthToken membership check', () => {
    const authorization = (memberships: unknown[]) => ({
      id: 'auth-1',
      organizationId: 'org-1',
      userId: 'user-1',
      organization: { id: 'org-1' },
      user: { id: 'user-1', organizations: memberships },
    });

    it('returns the authorization when the granting membership is active', async () => {
      const row = authorization([
        { organizationId: 'org-1', roleId: 'role-member', disabled: false },
      ]);
      repository.findByAccessToken.mockResolvedValue(row);

      await expect(service.getOrgByOAuthToken('pos_valid')).resolves.toBe(row);
      expect(repository.findByAccessToken).toHaveBeenCalledWith(
        sha256Lookup('pos_valid')
      );
    });

    it('returns null when the granting membership was removed', async () => {
      repository.findByAccessToken.mockResolvedValue(
        authorization([
          // The user is still a member of another org — that must not count.
          { organizationId: 'other-org', roleId: 'role-owner', disabled: false },
        ])
      );

      await expect(service.getOrgByOAuthToken('pos_stale')).resolves.toBeNull();
    });

    it('returns null when the granting membership is disabled', async () => {
      repository.findByAccessToken.mockResolvedValue(
        authorization([
          { organizationId: 'org-1', roleId: 'role-member', disabled: true },
        ])
      );

      await expect(service.getOrgByOAuthToken('pos_disabled')).resolves.toBeNull();
    });

    it('returns null when the token itself is unknown or expired', async () => {
      repository.findByAccessToken.mockResolvedValue(null);

      await expect(service.getOrgByOAuthToken('pos_nope')).resolves.toBeNull();
    });
  });

  describe('createAuthorizationCode', () => {
    it('rejects requests without a code_challenge (400)', async () => {
      await expect(
        service.createAuthorizationCode('app-1', 'user-1', 'org-1')
      ).rejects.toMatchObject({ status: 400 });
      expect(repository.createAuthorization).not.toHaveBeenCalled();
    });

    it('rejects a non-S256 code_challenge_method (400)', async () => {
      await expect(
        service.createAuthorizationCode('app-1', 'user-1', 'org-1', {
          codeChallenge: 'abc',
          codeChallengeMethod: 'plain',
        })
      ).rejects.toMatchObject({ status: 400 });
      expect(repository.createAuthorization).not.toHaveBeenCalled();
    });

    it('accepts an S256 challenge and stores it with the code', async () => {
      const code = await service.createAuthorizationCode('app-1', 'user-1', 'org-1', {
        codeChallenge: s256Challenge('verifier-1'),
        codeChallengeMethod: 'S256',
      });

      expect(typeof code).toBe('string');
      expect(repository.createAuthorization).toHaveBeenCalledWith(
        expect.objectContaining({
          authorizationCode: sha256Lookup(code),
          codeChallenge: s256Challenge('verifier-1'),
          codeChallengeMethod: 'S256',
        })
      );
    });
  });

  describe('exchangeCodeForToken', () => {
    const app = {
      id: 'app-1',
      clientSecret: sha256Lookup('pcs_secret'),
    };
    const storedAuth = {
      id: 'auth-1',
      oauthAppId: 'app-1',
      organizationId: 'org-1',
      userId: 'user-1',
      codeExpiresAt: new Date(Date.now() + 60_000),
      redirectUri: null,
      codeChallenge: s256Challenge('verifier-1'),
      codeChallengeMethod: 'S256',
      scope: null,
      organization: { paymentId: 'cus-1' },
      user: {
        id: 'user-1',
        activated: true,
        organizations: [{ organizationId: 'org-1', disabled: false }],
      },
    };

    beforeEach(() => {
      repository.getAppByClientId.mockResolvedValue(app);
      repository.findByCode.mockResolvedValue(storedAuth);
    });

    it('looks the code up by its sha256 hash only', async () => {
      await service.exchangeCodeForToken('the-code', 'client-1', 'pcs_secret', {
        codeVerifier: 'verifier-1',
      });
      expect(repository.findByCode).toHaveBeenCalledWith(sha256Lookup('the-code'));
    });

    it('rejects a client secret that only matches a legacy (non-sha256) stored value', async () => {
      repository.getAppByClientId.mockResolvedValue({
        id: 'app-1',
        clientSecret: 'legacy-cbc-hex',
      });

      await expect(
        service.exchangeCodeForToken('the-code', 'client-1', 'pcs_secret', {
          codeVerifier: 'verifier-1',
        })
      ).rejects.toMatchObject({ status: 401 });
    });

    it('rejects the exchange when no code_verifier is supplied (400)', async () => {
      await expect(
        service.exchangeCodeForToken('the-code', 'client-1', 'pcs_secret')
      ).rejects.toMatchObject({ status: 400 });
      expect(repository.exchangeCodeForToken).not.toHaveBeenCalled();
    });

    it('rejects a challenge-less legacy authorization row (400)', async () => {
      repository.findByCode.mockResolvedValue({
        ...storedAuth,
        codeChallenge: null,
        codeChallengeMethod: null,
      });

      await expect(
        service.exchangeCodeForToken('the-code', 'client-1', 'pcs_secret', {
          codeVerifier: 'verifier-1',
        })
      ).rejects.toMatchObject({ status: 400 });
      expect(repository.exchangeCodeForToken).not.toHaveBeenCalled();
    });

    it('rejects a mismatched code_verifier (400)', async () => {
      await expect(
        service.exchangeCodeForToken('the-code', 'client-1', 'pcs_secret', {
          codeVerifier: 'wrong-verifier',
        })
      ).rejects.toMatchObject({ status: 400 });
      expect(repository.exchangeCodeForToken).not.toHaveBeenCalled();
    });

    it('exchanges a valid code + verifier for tokens', async () => {
      const result = await service.exchangeCodeForToken(
        'the-code',
        'client-1',
        'pcs_secret',
        { codeVerifier: 'verifier-1' }
      );

      expect(result.access_token).toMatch(/^pos_/);
      expect(result.refresh_token).toMatch(/^posr_/);
      expect(result.expires_in).toBe(3600);
      expect(result.cus).toBe('cus-1');
      expect(repository.exchangeCodeForToken).toHaveBeenCalledWith(
        'auth-1',
        'org-1',
        'user-1',
        sha256Lookup('the-code'),
        sha256Lookup(result.access_token),
        expect.objectContaining({
          refreshToken: sha256Lookup(result.refresh_token),
        })
      );
    });

    it('rejects a concurrent loser without returning credentials', async () => {
      // Both requests read the same valid row; the conditional UPDATE only
      // claims the row when the presented code hash is still present. A count
      // of 0 means another exchange won and already persisted its tokens.
      repository.exchangeCodeForToken.mockResolvedValue({ count: 0 });

      await expect(
        service.exchangeCodeForToken('the-code', 'client-1', 'pcs_secret', {
          codeVerifier: 'verifier-1',
        })
      ).rejects.toMatchObject({
        status: 400,
        response: { error: 'invalid_grant' },
      });
    });

    it.each([
      [
        'a disabled membership',
        { organizations: [{ organizationId: 'org-1', disabled: true }] },
      ],
      ['a removed membership', { organizations: [] }],
      [
        'an enabled membership only in another org',
        { organizations: [{ organizationId: 'org-2', disabled: false }] },
      ],
      ['a deactivated user', { activated: false }],
    ])(
      'rejects a code whose granting user has %s (400) and issues nothing',
      async (_name, userOverride) => {
        repository.findByCode.mockResolvedValue({
          ...storedAuth,
          user: { ...storedAuth.user, ...userOverride },
        });

        await expect(
          service.exchangeCodeForToken('the-code', 'client-1', 'pcs_secret', {
            codeVerifier: 'verifier-1',
          })
        ).rejects.toMatchObject({
          status: 400,
          response: { error: 'invalid_grant' },
        });
        expect(repository.exchangeCodeForToken).not.toHaveBeenCalled();
      }
    );
  });

  describe('refreshAccessToken', () => {
    const app = {
      id: 'app-1',
      clientSecret: sha256Lookup('pcs_secret'),
    };
    const storedAuth = {
      id: 'auth-1',
      oauthAppId: 'app-1',
      organizationId: 'org-1',
      userId: 'user-1',
      refreshToken: sha256Lookup('old-refresh'),
      refreshTokenExpiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
    };

    beforeEach(() => {
      repository.getAppByClientId.mockResolvedValue(app);
      repository.findByRefreshToken.mockResolvedValue(storedAuth);
      repository.findByPreviousRefreshToken.mockResolvedValue(null);
    });

    it('rotates both tokens and stores the rotated-out refresh hash', async () => {
      const result = await service.refreshAccessToken(
        'old-refresh',
        'client-1',
        'pcs_secret'
      );

      expect(result).toEqual({
        access_token: expect.stringMatching(/^pos_/),
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: expect.stringMatching(/^posr_/),
      });
      expect(repository.updateTokens).toHaveBeenCalledWith(
        'auth-1',
        'org-1',
        'user-1',
        {
          accessToken: sha256Lookup(result.access_token),
          refreshToken: sha256Lookup(result.refresh_token),
          previousRefreshToken: sha256Lookup('old-refresh'),
          tokenExpiresAt: expect.any(Date),
          refreshTokenExpiresAt: expect.any(Date),
        }
      );
      expect(repository.findByPreviousRefreshToken).not.toHaveBeenCalled();
    });

    it('rejects the loser of a concurrent refresh without revoking the authorization', async () => {
      repository.updateTokens.mockResolvedValue({ count: 0 });
      repository.findByPreviousRefreshToken.mockResolvedValue(storedAuth);

      await expect(
        service.refreshAccessToken('old-refresh', 'client-1', 'pcs_secret')
      ).rejects.toMatchObject({
        status: 400,
        response: { error: 'invalid_grant' },
      });
      expect(repository.findByPreviousRefreshToken).not.toHaveBeenCalled();
      expect(repository.revokeAuthorization).not.toHaveBeenCalled();
    });

    it('revokes the authorization when a rotated-out token is replayed', async () => {
      repository.findByRefreshToken.mockResolvedValue(null);
      repository.findByPreviousRefreshToken.mockResolvedValue(storedAuth);

      await expect(
        service.refreshAccessToken('old-refresh', 'client-1', 'pcs_secret')
      ).rejects.toMatchObject({
        status: 400,
        response: { error: 'invalid_grant' },
      });
      expect(repository.revokeAuthorization).toHaveBeenCalledWith('user-1', 'auth-1');
      expect(repository.updateTokens).not.toHaveBeenCalled();
    });

    it('rejects a wrong client secret without looking up the token', async () => {
      await expect(
        service.refreshAccessToken('old-refresh', 'client-1', 'wrong-secret')
      ).rejects.toMatchObject({
        status: 401,
        response: { error: 'invalid_client' },
      });
      expect(repository.findByRefreshToken).not.toHaveBeenCalled();
      expect(repository.revokeAuthorization).not.toHaveBeenCalled();
    });

    it('rejects another app\'s rotated-out token without revoking its grant', async () => {
      repository.findByRefreshToken.mockResolvedValue(null);
      repository.findByPreviousRefreshToken.mockResolvedValue({
        ...storedAuth,
        oauthAppId: 'app-2',
      });

      await expect(
        service.refreshAccessToken('old-refresh', 'client-1', 'pcs_secret')
      ).rejects.toMatchObject({
        status: 400,
        response: { error: 'invalid_grant' },
      });
      expect(repository.revokeAuthorization).not.toHaveBeenCalled();
    });

    it('rejects an expired refresh token without rotating it', async () => {
      repository.findByRefreshToken.mockResolvedValue({
        ...storedAuth,
        refreshTokenExpiresAt: new Date(Date.now() - 60_000),
      });

      await expect(
        service.refreshAccessToken('old-refresh', 'client-1', 'pcs_secret')
      ).rejects.toMatchObject({
        status: 400,
        response: { error: 'invalid_grant' },
      });
      expect(repository.updateTokens).not.toHaveBeenCalled();
    });

    it('rejects a refresh token with no expiry without rotating or revoking it', async () => {
      repository.findByRefreshToken.mockResolvedValue({
        ...storedAuth,
        refreshTokenExpiresAt: null,
      });

      await expect(
        service.refreshAccessToken('old-refresh', 'client-1', 'pcs_secret')
      ).rejects.toMatchObject({
        status: 400,
        response: {
          error: 'invalid_grant',
          error_description: 'Refresh token expired or revoked',
        },
      });
      expect(repository.updateTokens).not.toHaveBeenCalled();
      expect(repository.findByPreviousRefreshToken).not.toHaveBeenCalled();
      expect(repository.revokeAuthorization).not.toHaveBeenCalled();
    });
  });

  describe('refreshAccessToken', () => {
    const app = {
      id: 'app-1',
      clientSecret: sha256Lookup('pcs_secret'),
    };
    const storedAuth = {
      id: 'auth-1',
      oauthAppId: 'app-1',
      organizationId: 'org-1',
      userId: 'user-1',
      revokedAt: null,
      refreshTokenExpiresAt: new Date(Date.now() + 60_000),
    };

    beforeEach(() => {
      repository.getAppByClientId.mockResolvedValue(app);
      repository.findByRefreshToken.mockResolvedValue(storedAuth);
    });

    it('rotates a refresh token that has a future expiry', async () => {
      const result = await service.refreshAccessToken(
        'posr_old',
        'pca_client',
        'pcs_secret'
      );

      expect(result.access_token).toMatch(/^pos_/);
      expect(result.refresh_token).toMatch(/^posr_/);
      expect(repository.findByRefreshToken).toHaveBeenCalledWith(
        sha256Lookup('posr_old')
      );
      expect(repository.updateTokens).toHaveBeenCalledWith(
        'auth-1',
        'org-1',
        'user-1',
        expect.objectContaining({
          refreshToken: sha256Lookup(result.refresh_token),
        })
      );
    });

    it('rejects a refresh token with no expiry', async () => {
      repository.findByRefreshToken.mockResolvedValue({
        ...storedAuth,
        refreshTokenExpiresAt: null,
      });

      await expect(
        service.refreshAccessToken('posr_legacy', 'pca_client', 'pcs_secret')
      ).rejects.toMatchObject({
        status: 400,
        response: { error: 'invalid_grant' },
      });
      expect(repository.updateTokens).not.toHaveBeenCalled();
    });

    it('rejects an expired refresh token', async () => {
      repository.findByRefreshToken.mockResolvedValue({
        ...storedAuth,
        refreshTokenExpiresAt: new Date(Date.now() - 1_000),
      });

      await expect(
        service.refreshAccessToken('posr_expired', 'pca_client', 'pcs_secret')
      ).rejects.toMatchObject({
        status: 400,
        response: { error: 'invalid_grant' },
      });
      expect(repository.updateTokens).not.toHaveBeenCalled();
    });
  });
});
