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
