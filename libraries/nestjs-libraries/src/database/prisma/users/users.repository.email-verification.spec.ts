import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersRepository } from './users.repository';
import {
  isPlaceholderLoginEmail,
  isProviderVerifiedEmail,
} from './email-verification';

describe('UsersRepository email verification', () => {
  const update = vi.fn();
  let repository: UsersRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new UsersRepository(
      { model: { user: { update } } } as any,
      { model: { session: {} } } as any,
      { model: { userProfile: {} } } as any,
      { model: { userOrganization: {} } } as any
    );
  });

  it('marks the address verified when an activation link is consumed', async () => {
    await repository.activateUser('user-1', true);

    expect(update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { activated: true, emailVerified: true },
    });
  });

  it('does not verify the address when an account is activated on login', async () => {
    await repository.activateUser('user-1');

    expect(update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { activated: true },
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
