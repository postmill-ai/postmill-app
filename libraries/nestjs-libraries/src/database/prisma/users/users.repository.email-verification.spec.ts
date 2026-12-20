import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersRepository } from './users.repository';
import {
  isPlaceholderLoginEmail,
  isProviderVerifiedEmail,
} from './email-verification';

describe('UsersRepository email verification', () => {
  const update = vi.fn();
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  let repository: UsersRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    updateMany.mockResolvedValue({ count: 1 });
    repository = new UsersRepository(
      { model: { user: { update, updateMany } } } as any,
      { model: { session: {} } } as any,
      { model: { userProfile: {} } } as any,
      { model: { userOrganization: {} } } as any,
      {} as any
    );
  });

  it('marks the address verified when an activation link is consumed', async () => {
    await repository.activateUserWithPassword('user-1', 'new-password');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', activated: false, providerName: 'LOCAL' },
      data: {
        activated: true,
        password: expect.any(String),
        emailVerified: true,
      },
    });
  });

  it('can upgrade verification without touching activation state', async () => {
    await repository.verifyUserEmail('user-1');

    expect(update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { emailVerified: true },
    });
  });
});

describe('email verification helpers', () => {
  it('recognizes provider placeholder addresses', () => {
    expect(isPlaceholderLoginEmail('x_1@x.login.postmill.local')).toBe(true);
    expect(
      isPlaceholderLoginEmail('fb_1@facebook.login.postmill.local')
    ).toBe(true);
    expect(isPlaceholderLoginEmail('wallet_abc')).toBe(true);
    expect(isPlaceholderLoginEmail('farcaster_1')).toBe(true);
    expect(isPlaceholderLoginEmail('jane@acme.com')).toBe(false);
  });

  it('only trusts a provider-supplied, verified, non-placeholder address', () => {
    expect(isProviderVerifiedEmail('jane@acme.com', true)).toBe(true);
    expect(isProviderVerifiedEmail('jane@acme.com', false)).toBe(false);
    expect(isProviderVerifiedEmail(undefined, true)).toBe(false);
    expect(isProviderVerifiedEmail('x_1@x.login.postmill.local', true)).toBe(
      false
    );
  });
});
