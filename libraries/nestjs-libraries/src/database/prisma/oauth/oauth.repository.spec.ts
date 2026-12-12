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
