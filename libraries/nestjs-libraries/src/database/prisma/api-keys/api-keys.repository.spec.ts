import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApiKeysRepository } from './api-keys.repository';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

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

  it('returns the key when the granting user has an enabled membership in the key org', async () => {
    const key = makeKey([
      {
        organizationId: 'org-1',
        disabled: false,
        roleRef: { key: 'admin' },
      },
    ]);
    const { repository } = makeRepository(key);

    await expect(repository.findActiveByHash('hash')).resolves.toBe(key);
  });

  it('keeps the revocation and expiry filters in the lookup', async () => {
    const { repository, findFirst } = makeRepository(null);

    await repository.findActiveByHash('hash');

    const where = findFirst.mock.calls[0][0].where;
    expect(where.hashedKey).toBe('hash');
    expect(where.revokedAt).toBeNull();
    expect(where.AND).toEqual([
      { OR: [{ expiresAt: null }, { expiresAt: { gte: expect.any(Date) } }] },
    ]);
  });

  it.each([
    [
      'disabled membership',
      [{ organizationId: 'org-1', disabled: true }],
    ],
    ['removed membership', []],
    [
      'enabled membership in another org only',
      [{ organizationId: 'org-2', disabled: false }],
    ],
  ])('fails closed for a %s', async (_name, organizations) => {
    const { repository } = makeRepository(makeKey(organizations));

    await expect(repository.findActiveByHash('hash')).resolves.toBeNull();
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

describe('ApiKeysRepository', () => {
  let repository: ApiKeysRepository;
  let tx: {
    apiKey: {
      update: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
    };
  };
  let prisma: { $transaction: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    tx = {
      apiKey: {
        update: vi.fn().mockResolvedValue({ id: 'old-key-id', revokedAt: new Date() }),
        create: vi.fn().mockResolvedValue({ id: 'new-key-id' }),
      },
    };
    prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    repository = new ApiKeysRepository(prisma as unknown as PrismaService);
  });

  describe('rotate', () => {
    it('revokes the old key and creates the replacement inside one transaction', async () => {
      const data = {
        name: 'rotated',
        hashedKey: 'hash-new',
        prefix: 'pm_live_abcd',
        expiresAt: null,
      };

      const result = await repository.rotate('old-key-id', 'user-1', 'org-1', data);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.apiKey.update).toHaveBeenCalledWith({
        where: { id: 'old-key-id', userId: 'user-1', organizationId: 'org-1' },
        data: { revokedAt: expect.any(Date) },
      });
      expect(tx.apiKey.create).toHaveBeenCalledWith({
        data: {
          ...data,
          userId: 'user-1',
          organizationId: 'org-1',
        },
      });
      expect(result).toEqual({ id: 'new-key-id' });
      expect(tx.apiKey.update.mock.invocationCallOrder[0]).toBeLessThan(
        tx.apiKey.create.mock.invocationCallOrder[0],
      );
    });

    it('propagates a replacement-creation failure so the transaction can roll back', async () => {
      tx.apiKey.create.mockRejectedValue(new Error('insert failed'));

      await expect(
        repository.rotate('old-key-id', 'user-1', 'org-1', {
          name: 'rotated',
          hashedKey: 'hash-new',
          prefix: 'pm_live_abcd',
          expiresAt: null,
        }),
      ).rejects.toThrow('insert failed');

      // Both writes were attempted through the transaction client, so Prisma
      // rolls back the revocation when the insert fails.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.apiKey.update).toHaveBeenCalledTimes(1);
      expect(tx.apiKey.create).toHaveBeenCalledTimes(1);
    });
  });
});
