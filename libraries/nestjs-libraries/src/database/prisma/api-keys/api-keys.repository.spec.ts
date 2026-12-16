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
