import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersRepository } from './users.repository';

describe('UsersRepository.activateUserWithPassword', () => {
  const updateMany = vi.fn();
  let repository: UsersRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new UsersRepository(
      { model: { user: { updateMany } } } as any,
      { model: { session: {} } } as any,
      { model: { userProfile: {} } } as any,
      { model: { userOrganization: {} } } as any,
      {} as any
    );
  });

  it('flips only a still-pending row and reports the winner', async () => {
    updateMany.mockResolvedValue({ count: 1 });
    await expect(repository.activateUserWithPassword('user-1', 'new-password')).resolves.toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', activated: false, providerName: 'LOCAL' },
      data: { activated: true, password: expect.any(String), emailVerified: true },
    });
  });

  it('reports false when another request already flipped the row', async () => {
    updateMany.mockResolvedValue({ count: 0 });
    await expect(repository.activateUserWithPassword('user-1', 'new-password')).resolves.toBe(false);
  });
});
