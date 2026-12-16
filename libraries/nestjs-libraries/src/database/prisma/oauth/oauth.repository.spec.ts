import { describe, it, expect, vi } from 'vitest';
import { OAuthRepository } from './oauth.repository';

/**
 * 2.1 — an expired-but-unrevoked pos_ token must not authenticate forever.
 * findByAccessToken must scope on both revokedAt AND tokenExpiresAt.
 * v1.0.0: the legacy `tokenExpiresAt: null` acceptance branch was removed —
 * a null expiry is treated as expired (fail closed).
 *
 * NOTE (4.5): this is a DELIBERATE white-box spec — it asserts the exact Prisma
 * `where` shape (`tokenExpiresAt: { gt }` + `revokedAt: null`). A semantically-equivalent
 * rewrite of the query would falsely fail here. That coupling is intentional for a
 * security-critical filter: the change-detector is the point (any edit to the
 * expiry/revocation predicate must be re-reviewed), so keep it white-box rather
 * than loosening it to a behavior-style matcher.
 */
describe('OAuthRepository.findByAccessToken', () => {
  const makeRepo = () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const oauthAuth = { model: { oAuthAuthorization: { findFirst } } } as any;
    const oauthApp = { model: { oAuthApp: {} } } as any;
    return { repo: new OAuthRepository(oauthApp, oauthAuth), findFirst };
  };

  it('requires a future tokenExpiresAt (null legacy rows rejected) and keeps revokedAt: null', () => {
    const { repo, findFirst } = makeRepo();
    repo.findByAccessToken('enc-token');

    const where = findFirst.mock.calls[0][0].where;
    expect(where.revokedAt).toBeNull();
    expect(where.OR).toBeUndefined();
    expect(where.tokenExpiresAt?.gt instanceof Date).toBe(true);
  });

  it('loads the subscription liveness columns public auth must evaluate', () => {
    const { repo, findFirst } = makeRepo();
    repo.findByAccessToken('enc-token');

    const select =
      findFirst.mock.calls[0][0].include.organization.include.subscription.select;
    expect(select).toEqual(
      expect.objectContaining({
        deletedAt: true,
        gracePeriodEnd: true,
        cancelAt: true,
      }),
    );
  });

  it('rejects a disabled or removed granting membership', async () => {
    const { repo, findFirst } = makeRepo();
    findFirst.mockResolvedValue({
      organizationId: 'org-1',
      user: {
        activated: true,
        organizations: [{ organizationId: 'org-1', disabled: true }],
      },
    });

    await expect(repo.findByAccessToken('enc-token')).resolves.toBeNull();

    findFirst.mockResolvedValue({
      organizationId: 'org-1',
      user: { activated: true, organizations: [] },
    });
    await expect(repo.findByRefreshToken('enc-refresh')).resolves.toBeNull();
  });

  it('requires an activated granting user for access and refresh lookups', async () => {
    const { repo, findFirst } = makeRepo();

    await repo.findByAccessToken('enc-token');
    await repo.findByRefreshToken('enc-refresh');

    expect(findFirst.mock.calls[0][0].where.user).toEqual({
      is: { activated: true },
    });
    expect(findFirst.mock.calls[1][0].where.user).toEqual({
      is: { activated: true },
    });
  });

  it('does not accept an enabled membership in a different organization', async () => {
    const { repo, findFirst } = makeRepo();
    findFirst.mockResolvedValue({
      organizationId: 'org-1',
      user: {
        activated: true,
        organizations: [{ organizationId: 'org-2', disabled: false }],
      },
    });

    await expect(repo.findByAccessToken('enc-token')).resolves.toBeNull();
  });
});


/**
 * KAN-1057 — the exchange must claim the row with a conditional UPDATE keyed on
 * the presented code hash. A plain `update({ where: { id } })` let two requests
 * that had already read the row both succeed and overwrite each other's tokens.
 */
describe('OAuthRepository.exchangeCodeForToken', () => {
  const makeRepo = (count = 1) => {
    const updateMany = vi.fn().mockResolvedValue({ count });
    const oauthAuth = {
      model: { oAuthAuthorization: { updateMany } },
    } as any;
    const oauthApp = { model: { oAuthApp: {} } } as any;
    return { repo: new OAuthRepository(oauthApp, oauthAuth), updateMany };
  };

  it('claims the code by id + presented hash + non-revoked row and clears it', async () => {
    const { repo, updateMany } = makeRepo();
    const tokenExpiresAt = new Date();
    const refreshTokenExpiresAt = new Date();

    const result = await repo.exchangeCodeForToken(
      'auth-1',
      'org-1',
      'user-1',
      'sha256:code',
      'sha256:token',
      {
        refreshToken: 'sha256:refresh',
        tokenExpiresAt,
        refreshTokenExpiresAt,
        scope: 'profile',
      }
    );

    expect(result).toEqual({ count: 1 });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'auth-1',
        organizationId: 'org-1',
        userId: 'user-1',
        authorizationCode: 'sha256:code',
        revokedAt: null,
      },
      data: expect.objectContaining({
        accessToken: 'sha256:token',
        authorizationCode: null,
        codeExpiresAt: null,
        refreshToken: 'sha256:refresh',
        tokenExpiresAt,
        refreshTokenExpiresAt,
        scope: 'profile',
      }),
    });
  });

  it('returns count 0 when the code was already consumed', async () => {
    const { repo } = makeRepo(0);
    await expect(
      repo.exchangeCodeForToken(
        'auth-1',
        'org-1',
        'user-1',
        'sha256:stale-code',
        'sha256:token'
      )
    ).resolves.toEqual({ count: 0 });
  });
});

describe('OAuthRepository authorization lifecycle', () => {
  const makeRepo = () => {
    const update = vi.fn().mockResolvedValue({ id: 'auth-1' });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const upsert = vi.fn().mockResolvedValue({ id: 'auth-1' });
    const oauthAuth = {
      model: { oAuthAuthorization: { update, updateMany, upsert } },
    } as any;
    const oauthApp = { model: { oAuthApp: {} } } as any;
    return {
      repo: new OAuthRepository(oauthApp, oauthAuth),
      update,
      updateMany,
      upsert,
    };
  };

  const authorizationData = {
    oauthAppId: 'app-1',
    userId: 'user-1',
    organizationId: 'org-1',
    authorizationCode: 'sha256:new-code',
    codeExpiresAt: new Date(Date.now() + 60_000),
  };

  it('revoking an authorization destroys its access and refresh credentials', async () => {
    const { repo, update } = makeRepo();
    await repo.revokeAuthorization('user-1', 'auth-1');

    expect(update).toHaveBeenCalledWith({
      where: { id: 'auth-1', userId: 'user-1' },
      data: {
        revokedAt: expect.any(Date),
        accessToken: null,
        tokenExpiresAt: null,
        refreshToken: null,
        previousRefreshToken: null,
        refreshTokenExpiresAt: null,
      },
    });
  });

  it('re-authorization clears credentials left on a previously revoked row', async () => {
    const { repo, upsert } = makeRepo();
    await repo.createAuthorization(authorizationData);

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          revokedAt: null,
          accessToken: null,
          tokenExpiresAt: null,
          refreshToken: null,
          refreshTokenExpiresAt: null,
        }),
      }),
    );
  });

  it('revoking every authorization for an app destroys their credentials too', async () => {
    const { repo, updateMany } = makeRepo();
    await repo.revokeAllForApp('app-1');

    expect(updateMany).toHaveBeenCalledWith({
      where: { oauthAppId: 'app-1', revokedAt: null },
      data: {
        revokedAt: expect.any(Date),
        accessToken: null,
        tokenExpiresAt: null,
        refreshToken: null,
        previousRefreshToken: null,
        refreshTokenExpiresAt: null,
      },
    });
  });
});

describe('OAuthRepository org-scoped mutations (TI-12)', () => {
  const makeRepo = (overrides: any = {}) => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'app-1', organizationId: 'org-1' });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const getAppByOrgId = vi.fn().mockResolvedValue({ id: 'app-1', organizationId: 'org-1' });
    const oauthApp = {
      model: {
        oAuthApp: {
          findFirst,
          updateMany,
        },
      },
    } as any;
    const oauthAuth = { model: { oAuthAuthorization: {} } } as any;
    const repo = new OAuthRepository(oauthApp, oauthAuth);
    if (overrides.getAppByOrgId) {
      repo.getAppByOrgId = overrides.getAppByOrgId;
    }
    return { repo, findFirst, updateMany, getAppByOrgId };
  };

  it('updateApp scopes the write by orgId', async () => {
    const { repo, updateMany, getAppByOrgId } = makeRepo();
    await repo.updateApp('org-1', { name: 'Updated' });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'app-1', organizationId: 'org-1' },
      data: { name: 'Updated' },
    });
  });

  it('deleteApp scopes the soft-delete by orgId', async () => {
    const { repo, updateMany } = makeRepo();
    const result = await repo.deleteApp('org-1');
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'app-1', organizationId: 'org-1' },
      }),
    );
    expect(result).toEqual(expect.objectContaining({ id: 'app-1' }));
  });

  it('updateClientSecret scopes the write by orgId', async () => {
    const { repo, updateMany } = makeRepo();
    await repo.updateClientSecret('org-1', 'new-secret');
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'app-1', organizationId: 'org-1' },
      data: { clientSecret: 'new-secret' },
    });
  });

  it('returns null when the org-scoped update affects no rows', async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'app-1', organizationId: 'org-1' });
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const oauthApp = {
      model: { oAuthApp: { findFirst, updateMany } },
    } as any;
    const repo = new OAuthRepository(oauthApp, { model: { oAuthAuthorization: {} } } as any);
    expect(await repo.updateApp('org-1', { name: 'Updated' })).toBeNull();
  });
});

describe('OAuthRepository refresh-token rotation', () => {
  const makeRepo = () => {
    const upsert = vi.fn().mockResolvedValue({});
    const findFirst = vi.fn().mockResolvedValue(null);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const oauthAuth = {
      model: { oAuthAuthorization: { upsert, findFirst, updateMany } },
    } as any;
    const repo = new OAuthRepository(
      { model: { oAuthApp: {} } } as any,
      oauthAuth
    );
    return { repo, upsert, findFirst, updateMany };
  };

  it('clears every issued token when an authorization is re-approved', async () => {
    const { repo, upsert } = makeRepo();
    await repo.createAuthorization({
      oauthAppId: 'app-1',
      userId: 'user-1',
      organizationId: 'org-1',
      authorizationCode: 'code-hash',
      codeExpiresAt: new Date(),
    });

    expect(upsert.mock.calls[0][0].update).toMatchObject({
      accessToken: null,
      tokenExpiresAt: null,
      refreshToken: null,
      previousRefreshToken: null,
      refreshTokenExpiresAt: null,
      revokedAt: null,
    });
  });

  it('finds rotated-out refresh hashes only on active authorizations', () => {
    const { repo, findFirst } = makeRepo();
    repo.findByPreviousRefreshToken('old-hash');

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        previousRefreshToken: 'old-hash',
        revokedAt: null,
      },
    });
  });

  it('persists the previous refresh hash during rotation', async () => {
    const { repo, updateMany } = makeRepo();
    const tokenExpiresAt = new Date();
    const refreshTokenExpiresAt = new Date();
    await repo.updateTokens('auth-1', 'org-1', 'user-1', {
      accessToken: 'new-access-hash',
      refreshToken: 'new-refresh-hash',
      previousRefreshToken: 'old-refresh-hash',
      tokenExpiresAt,
      refreshTokenExpiresAt,
    });

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'auth-1',
        organizationId: 'org-1',
        userId: 'user-1',
        refreshToken: 'old-refresh-hash',
        revokedAt: null,
      },
      data: {
        accessToken: 'new-access-hash',
        refreshToken: 'new-refresh-hash',
        previousRefreshToken: 'old-refresh-hash',
        tokenExpiresAt,
        refreshTokenExpiresAt,
      },
    });
    });
  });

describe('OAuthRepository.findByCode membership checks', () => {
  const makeRepo = () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const oauthAuth = { model: { oAuthAuthorization: { findFirst } } } as any;
    const oauthApp = { model: { oAuthApp: {} } } as any;
    return { repo: new OAuthRepository(oauthApp, oauthAuth), findFirst };
  };

  const makeAuth = (organizations: unknown[], activated = true) => ({
    id: 'auth-1',
    oauthAppId: 'app-1',
    organizationId: 'org-1',
    user: {
      id: 'user-1',
      activated,
      organizations,
    },
  });

  it('requires an activated user in the query', async () => {
    const { repo, findFirst } = makeRepo();

    await repo.findByCode('enc-code');

    expect(findFirst.mock.calls[0][0].where.user).toEqual({
      is: { activated: true },
    });
    expect(findFirst.mock.calls[0][0].where.revokedAt).toBeNull();
  });

  it('returns an authorization with an enabled matching membership', async () => {
    const auth = makeAuth([{ organizationId: 'org-1', disabled: false }]);
    const { repo, findFirst } = makeRepo();
    findFirst.mockResolvedValue(auth);

    await expect(repo.findByCode('enc-code')).resolves.toBe(auth);
  });

  it.each([
    ['disabled', [{ organizationId: 'org-1', disabled: true }]],
    ['removed', []],
    [
      'enabled only in another org',
      [{ organizationId: 'org-2', disabled: false }],
    ],
  ])('rejects a %s membership', async (_name, organizations) => {
    const { repo, findFirst } = makeRepo();
    findFirst.mockResolvedValue(makeAuth(organizations));

    await expect(repo.findByCode('enc-code')).resolves.toBeNull();
  });

  it('rejects a deactivated granting user even with an enabled membership', async () => {
    const { repo, findFirst } = makeRepo();
    findFirst.mockResolvedValue(
      makeAuth([{ organizationId: 'org-1', disabled: false }], false),
    );

    await expect(repo.findByCode('enc-code')).resolves.toBeNull();
  });
});
