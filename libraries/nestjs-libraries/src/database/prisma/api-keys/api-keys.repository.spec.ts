import { describe, expect, it, vi } from 'vitest';
import { ApiKeysRepository } from './api-keys.repository';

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
