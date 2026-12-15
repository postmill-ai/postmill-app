import { describe, it, expect, vi } from 'vitest';
import { FederationRepository } from './federation.repository';

/**
 * KAN-1057 — markCodeExchanged must be a conditional claim keyed on the code
 * hash. The previous plain `update({ where: { id } })` let two requests that
 * had already read the grant both overwrite the access token.
 */
describe('FederationRepository.markCodeExchanged', () => {
  const makeRepo = (count = 1) => {
    const updateMany = vi.fn().mockResolvedValue({ count });
    const identity = { model: { instanceIdentity: {} } } as any;
    const grant = {
      model: { federationGrant: { updateMany } },
    } as any;
    return { repo: new FederationRepository(identity, grant), updateMany };
  };

  it('claims the grant by id + presented hash + non-revoked row and clears the code', async () => {
    const { repo, updateMany } = makeRepo();
    const tokenExpiresAt = new Date();

    const result = await repo.markCodeExchanged('grant-1', 'sha256:code', {
      accessToken: 'sha256:token',
      tokenExpiresAt,
    });

    expect(result).toEqual({ count: 1 });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'grant-1',
        authorizationCode: 'sha256:code',
        revokedAt: null,
      },
      data: {
        authorizationCode: null,
        codeExpiresAt: null,
        accessToken: 'sha256:token',
        tokenExpiresAt,
      },
    });
  });

  it('returns count 0 when the code was already consumed', async () => {
    const { repo } = makeRepo(0);
    await expect(
      repo.markCodeExchanged('grant-1', 'sha256:stale-code', {
        accessToken: 'sha256:token',
        tokenExpiresAt: new Date(),
      })
    ).resolves.toEqual({ count: 0 });
  });
});

const makeGrant = (organizations: unknown[], activated = true) => ({
  id: 'grant-1',
  organizationId: 'org-1',
  user: {
    id: 'user-1',
    activated,
    organizations,
  },
});

const makeRepository = (grant: unknown) => {
  const findFirst = vi.fn().mockResolvedValue(grant);
  const federationGrant = { model: { federationGrant: { findFirst } } } as any;
  const instanceIdentity = { model: { instanceIdentity: {} } } as any;
  return {
    repository: new FederationRepository(instanceIdentity, federationGrant),
    findFirst,
  };
};

describe('FederationRepository.findByCode membership checks', () => {
  it('requires an activated user in the query', async () => {
    const { repository, findFirst } = makeRepository(null);

    await repository.findByCode('hash');

    expect(findFirst.mock.calls[0][0].where.user).toEqual({
      is: { activated: true },
    });
  });

  it('returns a grant with an enabled matching membership', async () => {
    const grant = makeGrant([{ organizationId: 'org-1', disabled: false }]);
    const { repository } = makeRepository(grant);

    await expect(repository.findByCode('hash')).resolves.toBe(grant);
  });

  it('rejects a disabled membership', async () => {
    const { repository } = makeRepository(
      makeGrant([{ organizationId: 'org-1', disabled: true }]),
    );

    await expect(repository.findByCode('hash')).resolves.toBeNull();
  });

  it('rejects a removed membership', async () => {
    const { repository } = makeRepository(makeGrant([]));

    await expect(repository.findByCode('hash')).resolves.toBeNull();
  });

  it('rejects a deactivated user even with an enabled membership', async () => {
    const { repository } = makeRepository(
      makeGrant([{ organizationId: 'org-1', disabled: false }], false),
    );

    await expect(repository.findByCode('hash')).resolves.toBeNull();
  });

  it('does not accept an enabled membership in a different organization', async () => {
    const { repository } = makeRepository(
      makeGrant([{ organizationId: 'org-2', disabled: false }]),
    );

    await expect(repository.findByCode('hash')).resolves.toBeNull();
  });
});

describe('FederationRepository.findByAccessToken membership checks', () => {
  it('requires an activated user in the query', async () => {
    const { repository, findFirst } = makeRepository(null);

    await repository.findByAccessToken('hash');

    expect(findFirst.mock.calls[0][0].where.user).toEqual({
      is: { activated: true },
    });
  });

  it('returns a grant with an enabled matching membership', async () => {
    const grant = makeGrant([{ organizationId: 'org-1', disabled: false }]);
    const { repository } = makeRepository(grant);

    await expect(repository.findByAccessToken('hash')).resolves.toBe(grant);
  });

  it('rejects a disabled membership', async () => {
    const { repository } = makeRepository(
      makeGrant([{ organizationId: 'org-1', disabled: true }]),
    );

    await expect(repository.findByAccessToken('hash')).resolves.toBeNull();
  });

  it('rejects a removed membership', async () => {
    const { repository } = makeRepository(makeGrant([]));

    await expect(repository.findByAccessToken('hash')).resolves.toBeNull();
  });

  it('rejects a deactivated user even with an enabled membership', async () => {
    const { repository } = makeRepository(
      makeGrant([{ organizationId: 'org-1', disabled: false }], false),
    );

    await expect(repository.findByAccessToken('hash')).resolves.toBeNull();
  });

  it('does not accept an enabled membership in a different organization', async () => {
    const { repository } = makeRepository(
      makeGrant([{ organizationId: 'org-2', disabled: false }]),
    );

    await expect(repository.findByAccessToken('hash')).resolves.toBeNull();
  });
});
