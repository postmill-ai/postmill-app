import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { UsersRepository } from './users.repository';

describe('UsersRepository activation password replacement', () => {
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

  it('activates the account and hashes the password chosen at activation', async () => {
    updateMany.mockResolvedValue({ count: 1 });

    await expect(repository.activateUserWithPassword(
      'user-1',
      'victim-chosen-password',
    )).resolves.toBe(true);

    const call = updateMany.mock.calls[0][0];
    expect(call.where).toEqual({
      id: 'user-1',
      activated: false,
      providerName: 'LOCAL',
    });
    expect(call.data.activated).toBe(true);
    expect(call.data.password).not.toBe('victim-chosen-password');
    expect(
      AuthService.comparePassword('victim-chosen-password', call.data.password),
    ).toBe(true);
    expect(
      AuthService.comparePassword('attacker-password', call.data.password),
    ).toBe(false);
  });
});
