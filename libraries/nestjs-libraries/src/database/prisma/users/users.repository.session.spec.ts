import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersRepository } from './users.repository';

describe('UsersRepository session rotation', () => {
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const update = vi.fn();
  let repository: UsersRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new UsersRepository(
      {} as any,
      { model: { session: { updateMany, update } } } as any,
      {} as any,
      {} as any,
      {} as any
    );
  });

  it('rotates only the expected unrevoked token hash', async () => {
    await expect(
      repository.rotateSessionToken(
        'session-1',
        'user-1',
        'new-hash',
        'current-hash',
        'ip',
        'ua'
      )
    ).resolves.toEqual({ count: 1 });

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'session-1',
        userId: 'user-1',
        tokenHash: 'current-hash',
        revokedAt: null,
      },
      data: {
        tokenHash: 'new-hash',
        previousTokenHash: 'current-hash',
        lastUsedAt: expect.any(Date),
        ip: 'ip',
        userAgent: 'ua',
      },
    });
    expect(update).not.toHaveBeenCalled();
  });
});
