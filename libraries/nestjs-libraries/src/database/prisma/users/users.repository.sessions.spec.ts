import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersRepository } from './users.repository';

describe('UsersRepository sessions', () => {
  const updateMany = vi.fn();
  let repository: UsersRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new UsersRepository(
      { model: { user: {} } } as any,
      { model: { session: { updateMany } } } as any,
      { model: { userProfile: {} } } as any,
      { model: { userOrganization: {} } } as any,
      {} as any
    );
  });

  it('revokes every session except the current session id', async () => {
    await repository.revokeAllSessionsExcept('user-1', 'session-current');

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        id: { not: 'session-current' },
        revokedAt: null,
      },
      data: { revokedAt: expect.any(Date) },
    });
  });
});
