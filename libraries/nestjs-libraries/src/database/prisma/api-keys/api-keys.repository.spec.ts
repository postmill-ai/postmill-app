import { describe, it, expect, vi } from 'vitest';
import { ApiKeysRepository } from './api-keys.repository';

/**
 * PublicAuthMiddleware only rejects a lapsed subscription if the lookups load
 * the teardown markers. A narrow subscription select would make a soft-deleted,
 * grace-lapsed or past-cancelAt row look live, so lock the columns here.
 */
describe('ApiKeysRepository.findActiveByHash', () => {
  const makeRepo = () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const repo = new ApiKeysRepository({ apiKey: { findFirst } } as any);
    return { repo, findFirst };
  };

  it('requires a non-revoked, unexpired key', () => {
    const { repo, findFirst } = makeRepo();
    repo.findActiveByHash('hash');

    const where = findFirst.mock.calls[0][0].where;
    expect(where.hashedKey).toBe('hash');
    expect(where.revokedAt).toBeNull();
    expect(where.AND?.[0]?.OR).toHaveLength(2);
  });

  it('loads the subscription liveness columns public auth must evaluate', () => {
    const { repo, findFirst } = makeRepo();
    repo.findActiveByHash('hash');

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
});

const makeKey = (organizations: unknown[], activated = true) => ({
  id: 'key-1',
  organizationId: 'org-1',
  user: {
    id: 'user-1',
    activated,
    organizations,
  },
});

const makeRepository = (key: unknown) => {
  const findFirst = vi.fn().mockResolvedValue(key);
  const prisma = { apiKey: { findFirst } } as any;
  return { repository: new ApiKeysRepository(prisma), findFirst };
};

describe('ApiKeysRepository.findActiveByHash membership checks', () => {
  it('requires an activated user in the query', async () => {
    const { repository, findFirst } = makeRepository(null);

    await repository.findActiveByHash('hash');

    expect(findFirst.mock.calls[0][0].where.user).toEqual({
      is: { activated: true },
    });
  });

  it('returns a credential with an enabled matching membership', async () => {
    const key = makeKey([{ organizationId: 'org-1', disabled: false }]);
    const { repository } = makeRepository(key);

    await expect(repository.findActiveByHash('hash')).resolves.toBe(key);
  });

  it.each([
    ['disabled', [{ organizationId: 'org-1', disabled: true }]],
    ['removed', []],
    ['enabled only in another org', [{ organizationId: 'org-2', disabled: false }]],
  ])('rejects a %s membership', async (_name, organizations) => {
    const { repository } = makeRepository(makeKey(organizations));

    await expect(repository.findActiveByHash('hash')).resolves.toBeNull();
  });

  it('rejects a deactivated granting user even with an enabled membership', async () => {
    const { repository } = makeRepository(
      makeKey([{ organizationId: 'org-1', disabled: false }], false),
    );

    await expect(repository.findActiveByHash('hash')).resolves.toBeNull();
  });
});
