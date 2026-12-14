import { describe, expect, it, vi } from 'vitest';
import { FederationRepository } from './federation.repository';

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
