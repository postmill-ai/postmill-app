import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { verify } from 'jsonwebtoken';
import {
  FEDERATION_AUDIENCE,
  FederationService,
} from './federation.service';

const sha256Lookup = (value: string) =>
  `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;

const s256Challenge = (verifier: string) =>
  crypto.createHash('sha256').update(verifier).digest('base64url').replace(/=+$/, '');

const REDIRECT_URI = 'https://store.example.com/cb';
const ISSUER = 'https://instance.example.com';

// In-memory stand-in for the InstanceIdentity table, including the DB-level
// guarantees the migration adds: one row per singleton key (the column defaults
// to 'instance', so even a caller that omits it collides), and a unique kid.
// The setImmediate yields make two callers interleave exactly like two replicas
// that both read an empty table before either insert commits.
const identityStore = () => {
  const rows: Array<Record<string, any>> = [];
  let sequence = 0;
  const singletonKey = (row: Record<string, any>) => row.singletonKey ?? 'instance';
  return {
    rows,
    async getIdentity() {
      await new Promise((resolve) => setImmediate(resolve));
      return (
        [...rows].sort(
          (a, b) =>
            a.createdAt.getTime() - b.createdAt.getTime() ||
            String(a.id).localeCompare(String(b.id))
        )[0] ?? null
      );
    },
    async createIdentity(data: Record<string, any>) {
      await new Promise((resolve) => setImmediate(resolve));
      if (rows.some((row) => singletonKey(row) === singletonKey(data))) {
        throw new Error(
          'Unique constraint failed on the fields: (`singletonKey`)'
        );
      }
      if (rows.some((row) => row.kid === data.kid)) {
        throw new Error('Unique constraint failed on the fields: (`kid`)');
      }
      const row = {
        ...data,
        id: `identity-${++sequence}`,
        createdAt: new Date(Date.now() + sequence),
      };
      rows.push(row);
      return row;
    },
  };
};

const makeGrant = (overrides: Record<string, unknown> = {}) => ({
  id: 'grant-1',
  userId: 'user-1',
  organizationId: 'org-1',
  codeExpiresAt: new Date(Date.now() + 60_000),
  redirectUri: REDIRECT_URI,
  codeChallenge: s256Challenge('verifier-1'),
  codeChallengeMethod: 'S256',
  nonce: 'nonce-1',
  scope: 'profile email org',
  organization: { id: 'org-1', name: 'Acme' },
  user: {
    id: 'user-1',
    email: 'jane@acme.com',
    activated: true,
    emailVerified: true,
    organizations: [
      { organizationId: 'org-1', disabled: false, roleRef: { key: 'owner' } },
    ],
    profile: {
      name: 'Jane',
      lastName: 'Doe',
      avatarUrl: 'https://img.example.com/avatar.png',
      picture: null,
    },
  },
  ...overrides,
});

const withUser = (overrides: Record<string, unknown>) => {
  const grant = makeGrant();
  return makeGrant({ user: { ...grant.user, ...overrides } });
};

describe('FederationService (Postmill ID)', () => {
  let repository: any;
  let encryption: any;
  let designService: any;
  let roles: any;
  let service: FederationService;
  let storedPrivateKeyPem: string;

  beforeEach(() => {
    process.env.BACKEND_URL = ISSUER;
    process.env.FRONTEND_URL = 'https://app.example.com';
    process.env.FEDERATION_TRUSTED_REDIRECT_URIS = REDIRECT_URI;
    storedPrivateKeyPem = '';
    repository = {
      getIdentity: vi.fn().mockResolvedValue(null),
      createIdentity: vi.fn().mockImplementation((data) => {
        storedPrivateKeyPem = data.privateKeyEnc.replace(/^enc:/, '');
        return Promise.resolve(data);
      }),
      upsertGrant: vi.fn().mockResolvedValue({}),
      findByCode: vi.fn(),
      markCodeExchanged: vi.fn().mockResolvedValue({ count: 1 }),
      findByAccessToken: vi.fn(),
      getGrantsForUser: vi.fn().mockResolvedValue([]),
      revoke: vi.fn().mockResolvedValue({}),
    };
    encryption = {
      encrypt: vi.fn((v: string) => `enc:${v}`),
      decrypt: vi.fn((v: string) => v.replace(/^enc:/, '')),
    };
    designService = {
      importDesign: vi.fn().mockResolvedValue({ id: 'design-1' }),
    };
    // Consent + install both resolve the granting member's CURRENT effective
    // permissions through RolesService (the same path OrgRbacGuard uses).
    roles = {
      getEffectivePermissions: vi
        .fn()
        .mockResolvedValue({ role: 'editor', permissions: ['media:create'] }),
    };
    service = new FederationService(repository, encryption, designService, roles);
  });

  afterEach(() => {
    delete process.env.BACKEND_URL;
    delete process.env.FRONTEND_URL;
    delete process.env.FEDERATION_TRUSTED_REDIRECT_URIS;
    delete process.env.FEDERATION_ISSUER;
    delete process.env.NEXT_PUBLIC_OVERRIDE_BACKEND_URL;
    delete process.env.NEXT_PUBLIC_BACKEND_URL;
  });

  describe('instance identity', () => {
    it('generates and stores an RS256 keypair on first use, private key encrypted', async () => {
      const jwks = await service.getJwks();

      expect(repository.createIdentity).toHaveBeenCalledOnce();
      const stored = repository.createIdentity.mock.calls[0][0];
      expect(stored.privateKeyEnc).toMatch(/^enc:/);
      // The singleton key is what makes concurrent first use collide; the random
      // row id and per-key kid never did.
      expect(stored.singletonKey).toBe('instance');
      expect(stored.kid).toMatch(/^[0-9a-f]{16}$/);
      expect(jwks.keys).toHaveLength(1);
      expect(jwks.keys[0]).toMatchObject({
        kty: 'RSA',
        use: 'sig',
        alg: 'RS256',
        kid: stored.kid,
      });
      // The stored PEM is a real RSA private key matching the advertised JWK.
      const keyObject = crypto.createPrivateKey(storedPrivateKeyPem);
      expect(keyObject.asymmetricKeyType).toBe('rsa');
    });

    it('reuses the stored identity on subsequent boots (decrypts, never regenerates)', async () => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      repository.getIdentity.mockResolvedValue({
        kid: 'abc123',
        publicJwk: publicKey.export({ format: 'jwk' }),
        privateKeyEnc: `enc:${privateKey.export({ type: 'pkcs8', format: 'pem' })}`,
      });

      const jwks = await service.getJwks();

      expect(repository.createIdentity).not.toHaveBeenCalled();
      expect(encryption.decrypt).toHaveBeenCalled();
      expect(jwks.keys[0].kid).toBe('abc123');
    });

    it('adopts the winning row when a concurrent boot creates the identity first', async () => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const winner = {
        kid: 'winner1',
        publicJwk: publicKey.export({ format: 'jwk' }),
        privateKeyEnc: `enc:${privateKey.export({ type: 'pkcs8', format: 'pem' })}`,
      };
      repository.getIdentity
        .mockResolvedValueOnce(null) // first read: no identity yet
        .mockResolvedValueOnce(winner); // after losing the create race
      repository.createIdentity.mockRejectedValue(
        new Error('Unique constraint failed')
      );

      const jwks = await service.getJwks();

      expect(jwks.keys[0].kid).toBe('winner1');
    });

    it('rethrows a persistent createIdentity failure instead of recursing', async () => {
      repository.getIdentity.mockResolvedValue(null);
      repository.createIdentity.mockRejectedValue(new Error('db down'));

      await expect(service.getJwks()).rejects.toThrow('db down');
      // One create attempt only — no retry loop, no stack growth.
      expect(repository.createIdentity).toHaveBeenCalledTimes(1);
    });

    // Regression guard for the divergent-signing-key bug: independent random row
    // ids + a kid unique per generated key meant two empty-table inserts both
    // succeeded, so the catch-based winner reread never ran.
    describe('concurrent first use', () => {
      const useStore = () => {
        const store = identityStore();
        repository.getIdentity.mockImplementation(() => store.getIdentity());
        repository.createIdentity.mockImplementation((data: any) =>
          store.createIdentity(data)
        );
        return store;
      };

      const replica = () =>
        new FederationService(repository, encryption, designService);

      it('converges two replicas racing their first JWKS on one identity', async () => {
        const store = useStore();

        const jwks = await Promise.all([replica().getJwks(), replica().getJwks()]);

        expect(jwks[0].keys[0].kid).toBe(jwks[1].keys[0].kid);
        expect(store.rows).toHaveLength(1);
        // The loser adopted the winner's row through the constraint, it did not
        // overwrite the cache with its own generated key.
        expect(jwks[0].keys[0].kid).toBe(store.rows[0].kid);
      });

      it('converges two concurrent first requests inside one replica', async () => {
        const store = useStore();
        const jwks = await Promise.all([service.getJwks(), service.getJwks()]);

        expect(jwks[0].keys[0].kid).toBe(jwks[1].keys[0].kid);
        expect(store.rows).toHaveLength(1);
      });

      it('signs id_tokens with a kid every replica advertises', async () => {
        const store = useStore();
        repository.findByCode.mockResolvedValue(makeGrant());

        const token = await replica().exchangeCode(
          'the-code',
          REDIRECT_URI,
          'verifier-1'
        );
        const jwks = await replica().getJwks();

        const header = JSON.parse(
          Buffer.from(token.id_token.split('.')[0], 'base64url').toString()
        ) as { kid: string };
        expect(header.kid).toBe(jwks.keys[0].kid);
        expect(store.rows).toHaveLength(1);
        expect(
          verify(
            token.id_token,
            crypto.createPublicKey({
              key: {
                kty: jwks.keys[0].kty,
                n: jwks.keys[0].n,
                e: jwks.keys[0].e,
              },
              format: 'jwk',
            }),
            { algorithms: ['RS256'], audience: FEDERATION_AUDIENCE, issuer: ISSUER }
          )
        ).toMatchObject({ sub: 'user-1' });
      });
    });
  });

  describe('validateAuthorizeRequest', () => {
    it('accepts an allow-listed redirect_uri', () => {
      expect(service.validateAuthorizeRequest(REDIRECT_URI)).toEqual({
        redirectUri: REDIRECT_URI,
      });
    });

    it('rejects a redirect_uri outside the pinned allow-list (400)', () => {
      expect(() =>
        service.validateAuthorizeRequest('https://evil.example.com/cb')
      ).toThrowError(
        expect.objectContaining({ status: 400 })
      );
    });

    it('rejects a missing redirect_uri (400)', () => {
      expect(() => service.validateAuthorizeRequest(undefined)).toThrowError(
        expect.objectContaining({ status: 400 })
      );
    });

    // Every other test in this file sets FEDERATION_TRUSTED_REDIRECT_URIS in
    // beforeEach, so the baked-in default — the value production actually runs
    // on, since the variable is optional — was covered by nothing at all. It has
    // to agree character for character with the store's own callbackUrl().
    describe('with no FEDERATION_TRUSTED_REDIRECT_URIS set', () => {
      beforeEach(() => {
        delete process.env.FEDERATION_TRUSTED_REDIRECT_URIS;
      });

      it('falls back to the template store callback, per-provider path included', () => {
        const uri = 'https://templates.postmill.ai/auth/callback/postmill';

        expect(service.validateAuthorizeRequest(uri)).toEqual({
          redirectUri: uri,
        });
      });

      it('rejects the bare /auth/callback path — matching is exact, not prefix', () => {
        expect(() =>
          service.validateAuthorizeRequest(
            'https://templates.postmill.ai/auth/callback'
          )
        ).toThrowError(expect.objectContaining({ status: 400 }));
      });
    });
  });

  describe('createAuthorizationCode', () => {
    const pkce = {
      codeChallenge: s256Challenge('verifier-1'),
      codeChallengeMethod: 'S256',
    };

    it('rejects requests without an S256 code_challenge (400)', async () => {
      await expect(
        service.createAuthorizationCode('user-1', 'org-1', {
          redirectUri: REDIRECT_URI,
        })
      ).rejects.toMatchObject({ status: 400 });
      expect(repository.upsertGrant).not.toHaveBeenCalled();
    });

    it('rejects an untrusted redirect_uri before anything is stored (400)', async () => {
      await expect(
        service.createAuthorizationCode('user-1', 'org-1', {
          redirectUri: 'https://evil.example.com/cb',
          ...pkce,
        })
      ).rejects.toMatchObject({ status: 400 });
      expect(repository.upsertGrant).not.toHaveBeenCalled();
    });

    it('rejects a scope with no known federation scopes (400)', async () => {
      await expect(
        service.createAuthorizationCode('user-1', 'org-1', {
          redirectUri: REDIRECT_URI,
          scope: 'mcp:read mcp:posts:write',
          ...pkce,
        })
      ).rejects.toMatchObject({ status: 400 });
      expect(repository.upsertGrant).not.toHaveBeenCalled();
    });

    it('stores a hashed code with only known scopes and the nonce', async () => {
      const code = await service.createAuthorizationCode('user-1', 'org-1', {
        redirectUri: REDIRECT_URI,
        scope: 'profile email made:up',
        nonce: 'nonce-1',
        ...pkce,
      });

      expect(repository.upsertGrant).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          organizationId: 'org-1',
          authorizationCode: sha256Lookup(code),
          codeChallenge: pkce.codeChallenge,
          nonce: 'nonce-1',
          scope: 'profile email',
        })
      );
    });

    it('persists an explicitly requested templates:install scope on the grant', async () => {
      await service.createAuthorizationCode('user-1', 'org-1', {
        redirectUri: REDIRECT_URI,
        scope: 'profile email org templates:install',
        ...pkce,
      });

      expect(repository.upsertGrant).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'profile email org templates:install' })
      );
    });

    it('rejects templates:install for a read-only member and stores no grant (403)', async () => {
      roles.getEffectivePermissions.mockResolvedValue({
        role: 'viewer',
        permissions: ['media:read'],
      });

      await expect(
        service.createAuthorizationCode('user-1', 'org-1', {
          redirectUri: REDIRECT_URI,
          scope: 'profile email org templates:install',
          ...pkce,
        })
      ).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ error: 'access_denied' }),
      });

      expect(roles.getEffectivePermissions).toHaveBeenCalledWith('org-1', 'user-1');
      expect(repository.upsertGrant).not.toHaveBeenCalled();
    });

    it('accepts media:manage as the grant-level capability', async () => {
      roles.getEffectivePermissions.mockResolvedValue({
        role: 'admin',
        permissions: ['media:manage'],
      });

      await service.createAuthorizationCode('user-1', 'org-1', {
        redirectUri: REDIRECT_URI,
        scope: 'profile templates:install',
        ...pkce,
      });

      expect(repository.upsertGrant).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'profile templates:install' })
      );
    });

    it('lets a platform super-admin consent to templates:install without an org media permission', async () => {
      roles.getEffectivePermissions.mockResolvedValue({
        role: 'viewer',
        permissions: ['media:read'],
      });

      await service.createAuthorizationCode('user-1', 'org-1', {
        redirectUri: REDIRECT_URI,
        scope: 'profile templates:install',
        isSuperAdmin: true,
        ...pkce,
      });

      expect(roles.getEffectivePermissions).not.toHaveBeenCalled();
      expect(repository.upsertGrant).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'profile templates:install' })
      );
    });

    it('does not require media permissions for identity-only consent', async () => {
      roles.getEffectivePermissions.mockResolvedValue(null);

      await service.createAuthorizationCode('user-1', 'org-1', {
        redirectUri: REDIRECT_URI,
        scope: 'profile email org',
        ...pkce,
      });

      expect(roles.getEffectivePermissions).not.toHaveBeenCalled();
      expect(repository.upsertGrant).toHaveBeenCalled();
    });

    it('never grants templates:install by DEFAULT — an omitted scope is identity-only', async () => {
      // Regression guard for the first write-capable federation scope: a client
      // that predates it (or omits `scope`) must not silently gain it.
      await service.createAuthorizationCode('user-1', 'org-1', {
        redirectUri: REDIRECT_URI,
        ...pkce,
      });

      const stored = repository.upsertGrant.mock.calls[0][0];
      expect(stored.scope).toBe('profile email org');
      expect(stored.scope).not.toContain('templates:install');
    });
  });

  describe('exchangeCode', () => {
    beforeEach(() => {
      repository.findByCode.mockResolvedValue(makeGrant());
    });

    const exchange = (verifier = 'verifier-1') =>
      service.exchangeCode('the-code', REDIRECT_URI, verifier);

    it('looks the code up by its sha256 hash only', async () => {
      await exchange();
      expect(repository.findByCode).toHaveBeenCalledWith(sha256Lookup('the-code'));
    });

    it('rejects an unknown code (400)', async () => {
      repository.findByCode.mockResolvedValue(null);
      await expect(exchange()).rejects.toMatchObject({ status: 400 });
    });

    it('rejects an expired code (400)', async () => {
      repository.findByCode.mockResolvedValue(
        makeGrant({ codeExpiresAt: new Date(Date.now() - 1000) })
      );
      await expect(exchange()).rejects.toMatchObject({ status: 400 });
    });

    it('rejects a code whose consenting membership was removed before exchange', async () => {
      const grant = makeGrant();
      grant.user.organizations = [
        { organizationId: 'other-org', roleRef: { key: 'owner' }, disabled: false },
      ];
      repository.findByCode.mockResolvedValue(grant);

      await expect(exchange()).rejects.toMatchObject({ status: 400 });
      expect(repository.markCodeExchanged).not.toHaveBeenCalled();
    });

    it('rejects a redirect_uri mismatch (400)', async () => {
      await expect(
        service.exchangeCode('the-code', `${REDIRECT_URI}/other`, 'verifier-1')
      ).rejects.toMatchObject({ status: 400 });
    });

    it('rejects a missing or wrong code_verifier (400)', async () => {
      await expect(
        service.exchangeCode('the-code', REDIRECT_URI)
      ).rejects.toMatchObject({ status: 400 });
      await expect(exchange('wrong-verifier')).rejects.toMatchObject({
        status: 400,
      });
      expect(repository.markCodeExchanged).not.toHaveBeenCalled();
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
      'rejects a code whose granting user has %s (400) and signs nothing',
      async (_name, userOverride) => {
        repository.findByCode.mockResolvedValue(
          makeGrant({ user: { ...makeGrant().user, ...userOverride } })
        );

        await expect(exchange()).rejects.toMatchObject({
          status: 400,
          response: { error: 'invalid_grant' },
        });
        expect(repository.markCodeExchanged).not.toHaveBeenCalled();
        // Signing (and therefore the identity keypair) is never reached.
        expect(repository.getIdentity).not.toHaveBeenCalled();
      }
    );

    it('returns a posf_ access token and a verifiable RS256 id_token with full claims', async () => {
      const result = await exchange();

      expect(result.access_token).toMatch(/^posf_/);
      expect(result.expires_in).toBe(3600);
      expect(repository.markCodeExchanged).toHaveBeenCalledWith(
        'grant-1',
        sha256Lookup('the-code'),
        {
          accessToken: sha256Lookup(result.access_token),
          tokenExpiresAt: expect.any(Date),
        }
      );

      const publicKey = crypto.createPublicKey(storedPrivateKeyPem);
      const claims = verify(result.id_token, publicKey, {
        algorithms: ['RS256'],
        audience: FEDERATION_AUDIENCE,
        issuer: ISSUER,
      }) as Record<string, unknown>;

      expect(claims.sub).toBe('user-1');
      expect(claims.nonce).toBe('nonce-1');
      expect(claims.name).toBe('Jane Doe');
      expect(claims.picture).toBe('https://img.example.com/avatar.png');
      expect(claims.email).toBe('jane@acme.com');
      expect(claims.email_verified).toBe(true);
      expect(claims.org).toEqual({ id: 'org-1', name: 'Acme', role: 'owner' });
    });

    it('rejects a concurrent loser without returning an access token', async () => {
      // Both requests read the same grant; the conditional UPDATE only claims
      // the row while the presented code hash is still present.
      repository.markCodeExchanged.mockResolvedValue({ count: 0 });

      await expect(exchange()).rejects.toMatchObject({
        status: 400,
        response: { error: 'invalid_grant' },
      });
    });

    it('reports email_verified false when the account is activated but the address was never proven', async () => {
      // The regression: `activated` is true for every OAuth sign-up and for
      // LOCAL accounts auto-activated while email delivery is off.
      repository.findByCode.mockResolvedValue(
        withUser({ activated: true, emailVerified: false })
      );

      const result = await exchange();
      const publicKey = crypto.createPublicKey(storedPrivateKeyPem);
      const claims = verify(result.id_token, publicKey, {
        algorithms: ['RS256'],
        audience: FEDERATION_AUDIENCE,
        issuer: ISSUER,
      }) as Record<string, unknown>;

      expect(claims.email).toBe('jane@acme.com');
      expect(claims.email_verified).toBe(false);
    });

    it('never reports a placeholder address as verified, even if the stored flag is set', async () => {
      for (const email of [
        'x_123@x.login.postmill.local',
        'fb_123@facebook.login.postmill.local',
        'wallet_abc123',
        'farcaster_42',
      ]) {
        repository.findByCode.mockResolvedValue(
          withUser({ email, emailVerified: true })
        );

        const result = await exchange();
        const publicKey = crypto.createPublicKey(storedPrivateKeyPem);
        const claims = verify(result.id_token, publicKey, {
          algorithms: ['RS256'],
          audience: FEDERATION_AUDIENCE,
          issuer: ISSUER,
        }) as Record<string, unknown>;

        expect(claims.email).toBe(email);
        expect(claims.email_verified).toBe(false);
      }
    });

    it('omits email and org claims when those scopes were not granted', async () => {
      repository.findByCode.mockResolvedValue(makeGrant({ scope: 'profile' }));

      const result = await exchange();
      const publicKey = crypto.createPublicKey(storedPrivateKeyPem);
      const claims = verify(result.id_token, publicKey, {
        algorithms: ['RS256'],
        audience: FEDERATION_AUDIENCE,
        issuer: ISSUER,
      }) as Record<string, unknown>;

      expect(claims.name).toBe('Jane Doe');
      expect(claims.email).toBeUndefined();
      expect(claims.org).toBeUndefined();
    });
  });

  describe('getUserInfo', () => {
    it('returns null for a rejected token', async () => {
      repository.findByAccessToken.mockResolvedValue(null);
      await expect(service.getUserInfo('posf_nope')).resolves.toBeNull();
      expect(repository.findByAccessToken).toHaveBeenCalledWith(
        sha256Lookup('posf_nope')
      );
    });

    it('returns scope-gated claims for a valid token', async () => {
      repository.findByAccessToken.mockResolvedValue(
        makeGrant({ scope: 'email org' })
      );

      const claims = await service.getUserInfo('posf_valid');

      expect(claims).toEqual({
        sub: 'user-1',
        email: 'jane@acme.com',
        email_verified: true,
        org: { id: 'org-1', name: 'Acme', role: 'owner' },
      });
    });

    it('returns null when the granting membership was removed', async () => {
      const grant = makeGrant({ scope: 'email org' });
      grant.user.organizations = [
        // A membership in a different org must not authenticate this grant.
        { organizationId: 'other-org', roleRef: { key: 'owner' }, disabled: false },
      ];
      repository.findByAccessToken.mockResolvedValue(grant);

      await expect(service.getUserInfo('posf_stale')).resolves.toBeNull();
    });

    it('returns null when the granting membership is disabled', async () => {
      const grant = makeGrant({ scope: 'email org' });
      grant.user.organizations = [
        { organizationId: 'org-1', roleRef: { key: 'owner' }, disabled: true },
      ];
      repository.findByAccessToken.mockResolvedValue(grant);

      await expect(service.getUserInfo('posf_disabled')).resolves.toBeNull();
    });
  });

  describe('getDiscoveryDocument', () => {
    it('advertises the federation endpoints, scopes and fixed audience', async () => {
      const doc = await service.getDiscoveryDocument();

      expect(doc).toMatchObject({
        issuer: ISSUER,
        authorization_endpoint:
          'https://app.example.com/oauth/authorize?client=federation',
        token_endpoint: `${ISSUER}/federation/token`,
        userinfo_endpoint: `${ISSUER}/federation/userinfo`,
        jwks_uri: `${ISSUER}/federation/jwks`,
        code_challenge_methods_supported: ['S256'],
        id_token_signing_alg_values_supported: ['RS256'],
        audience: FEDERATION_AUDIENCE,
      });
      expect(doc.scopes_supported).toEqual(['profile', 'email', 'org', 'templates:install']);
    });

    it('advertises same-host /api endpoints when only NEXT_PUBLIC_BACKEND_URL is set', async () => {
      delete process.env.BACKEND_URL;
      process.env.NEXT_PUBLIC_BACKEND_URL = 'https://instance.example.com/api/';
      process.env.FRONTEND_URL = 'https://instance.example.com';

      const doc = await service.getDiscoveryDocument();

      expect(doc).toMatchObject({
        issuer: 'https://instance.example.com/api',
        authorization_endpoint:
          'https://instance.example.com/oauth/authorize?client=federation',
        token_endpoint: 'https://instance.example.com/api/federation/token',
        userinfo_endpoint: 'https://instance.example.com/api/federation/userinfo',
        jwks_uri: 'https://instance.example.com/api/federation/jwks',
      });
    });

    it('keeps FEDERATION_ISSUER as the explicit highest-priority override', async () => {
      process.env.FEDERATION_ISSUER = 'https://login.example.com/api/';
      process.env.NEXT_PUBLIC_OVERRIDE_BACKEND_URL = 'https://override.example.com/api';
      process.env.NEXT_PUBLIC_BACKEND_URL = 'https://instance.example.com/api';

      const doc = await service.getDiscoveryDocument();

      expect(doc.issuer).toBe('https://login.example.com/api');
      expect(doc.token_endpoint).toBe('https://login.example.com/api/federation/token');
    });

    it('fails loudly (500) when FRONTEND_URL is unset instead of advertising "undefined/..."', async () => {
      delete process.env.FRONTEND_URL;

      await expect(service.getDiscoveryDocument()).rejects.toMatchObject({
        status: 500,
      });
    });
  });

  describe('revoke', () => {
    it('returns success when a grant was revoked', async () => {
      repository.revoke.mockResolvedValue(1);
      await expect(service.revoke('user-1', 'grant-1')).resolves.toEqual({
        success: true,
      });
      expect(repository.revoke).toHaveBeenCalledWith('user-1', 'grant-1');
    });

    it('404s on an unknown or foreign grant id', async () => {
      repository.revoke.mockResolvedValue(0);
      await expect(service.revoke('user-1', 'nope')).rejects.toMatchObject({
        status: 404,
      });
    });
  });

  describe('installTemplate (templates:install capability scope)', () => {
    const file = { originalname: 'template.pdesign', path: '/tmp/spool-1', size: 1234 };

    it('installs into the granting org+user and returns the designer openUrl', async () => {
      repository.findByAccessToken.mockResolvedValue(
        makeGrant({ scope: 'profile email org templates:install' })
      );

      const out = await service.installTemplate('posf_valid', file);

      expect(repository.findByAccessToken).toHaveBeenCalledWith(sha256Lookup('posf_valid'));
      expect(designService.importDesign).toHaveBeenCalledWith('org-1', 'user-1', file);
      expect(out).toEqual({
        designId: 'design-1',
        openUrl: 'https://app.example.com/media/designer?designId=design-1',
      });
    });

    it('401s a rejected token without importing a design', async () => {
      repository.findByAccessToken.mockResolvedValue(null);

      await expect(service.installTemplate('posf_nope', file)).rejects.toMatchObject({
        status: 401,
        response: { error: 'invalid_token' },
      });
      expect(designService.importDesign).not.toHaveBeenCalled();
    });

    it('401s when the granting membership was removed, even with templates:install', async () => {
      const grant = makeGrant({ scope: 'profile org templates:install' });
      grant.user.organizations = [
        { organizationId: 'other-org', roleRef: { key: 'owner' }, disabled: false },
      ];
      repository.findByAccessToken.mockResolvedValue(grant);

      await expect(service.installTemplate('posf_stale', file)).rejects.toMatchObject({
        status: 401,
        response: { error: 'invalid_token' },
      });
      expect(designService.importDesign).not.toHaveBeenCalled();
    });

    it('403s with insufficient_scope when the grant never consented to templates:install', async () => {
      repository.findByAccessToken.mockResolvedValue(
        makeGrant({ scope: 'profile email org' })
      );

      await expect(service.installTemplate('posf_readonly', file)).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ error: 'insufficient_scope' }),
      });
      expect(designService.importDesign).not.toHaveBeenCalled();
    });

    it('403s without importing when the granting member was downgraded after consent', async () => {
      repository.findByAccessToken.mockResolvedValue(
        makeGrant({ scope: 'profile email org templates:install' })
      );
      roles.getEffectivePermissions.mockResolvedValue({
        role: 'viewer',
        permissions: ['media:read'],
      });

      await expect(service.installTemplate('posf_valid', file)).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ error: 'access_denied' }),
      });

      expect(roles.getEffectivePermissions).toHaveBeenCalledWith('org-1', 'user-1');
      expect(designService.importDesign).not.toHaveBeenCalled();
    });

    it('403s without importing when the granting membership was removed', async () => {
      repository.findByAccessToken.mockResolvedValue(
        makeGrant({ scope: 'profile email org templates:install' })
      );
      roles.getEffectivePermissions.mockResolvedValue(null);

      await expect(service.installTemplate('posf_valid', file)).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ error: 'access_denied' }),
      });
      expect(designService.importDesign).not.toHaveBeenCalled();
    });

    it('installs when the granting member has media:manage', async () => {
      repository.findByAccessToken.mockResolvedValue(
        makeGrant({ scope: 'profile email org templates:install' })
      );
      roles.getEffectivePermissions.mockResolvedValue({
        role: 'admin',
        permissions: ['media:manage'],
      });

      const out = await service.installTemplate('posf_valid', file);

      expect(out.designId).toBe('design-1');
      expect(designService.importDesign).toHaveBeenCalledWith('org-1', 'user-1', file);
    });

    it('lets a platform super-admin install without an org media permission', async () => {
      repository.findByAccessToken.mockResolvedValue(
        makeGrant({
          scope: 'profile email org templates:install',
          user: { ...makeGrant().user, isSuperAdmin: true },
        })
      );
      roles.getEffectivePermissions.mockResolvedValue(null);

      const out = await service.installTemplate('posf_valid', file);

      expect(out.designId).toBe('design-1');
      expect(roles.getEffectivePermissions).not.toHaveBeenCalled();
      expect(designService.importDesign).toHaveBeenCalledWith('org-1', 'user-1', file);
    });

    it('the scope survives the full authorize → token → install arc', async () => {
      // The authorization record is the grant's persisted scope string: written
      // at consent (createAuthorizationCode), carried into the token response
      // (exchangeCode), and enforced at install time from the SAME stored value.
      repository.findByCode.mockResolvedValue(
        makeGrant({ scope: 'profile templates:install' })
      );
      const exchanged = await service.exchangeCode('the-code', REDIRECT_URI, 'verifier-1');
      expect(exchanged.scope).toBe('profile templates:install');

      repository.findByAccessToken.mockResolvedValue(
        makeGrant({ scope: exchanged.scope })
      );
      const out = await service.installTemplate('posf_valid', file);
      expect(out.designId).toBe('design-1');
    });
  });
});
