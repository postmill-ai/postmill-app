import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { UsersRepository } from './users.repository';

describe('UsersRepository.resetPasswordWithToken', () => {
  const updateUserMany = vi.fn();
  const revokeSessions = vi.fn();
  const transaction = vi.fn();
  let repository: UsersRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    const tx = {
      user: { updateMany: updateUserMany },
      session: { updateMany: revokeSessions },
    };
    transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) =>
      fn(tx)
    );
    repository = new UsersRepository(
      { model: { user: {} } } as any,
      { model: { session: {} } } as any,
      { model: { userProfile: {} } } as any,
      { model: { userOrganization: {} } } as any,
      { model: { $transaction: transaction } } as any
    );
  });

  it('conditionally replaces the old hash and revokes sessions in the same transaction', async () => {
    updateUserMany.mockResolvedValue({ count: 1 });
    revokeSessions.mockResolvedValue({ count: 2 });

    await expect(
      repository.resetPasswordWithToken(
        'user-1',
        'old-password-hash',
        'new-password'
      )
    ).resolves.toBe(true);

    expect(transaction).toHaveBeenCalledTimes(1);
    const update = updateUserMany.mock.calls[0][0];
    expect(update.where).toEqual({
      id: 'user-1',
      providerName: 'LOCAL',
      password: 'old-password-hash',
    });
    expect(update.data.password).not.toBe('new-password');
    expect(AuthService.comparePassword('new-password', update.data.password)).toBe(
      true
    );
    expect(revokeSessions).toHaveBeenCalledWith({
      where: { userId: 'user-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it('returns false without revoking sessions when another request won the update', async () => {
    updateUserMany.mockResolvedValue({ count: 0 });

    await expect(
      repository.resetPasswordWithToken(
        'user-1',
        'old-password-hash',
        'new-password'
      )
    ).resolves.toBe(false);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(revokeSessions).not.toHaveBeenCalled();
  });
});
