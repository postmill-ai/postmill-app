import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersRepository } from './users.repository';

describe('UsersRepository email lookup', () => {
  const findFirst = vi.fn();
  let repository: UsersRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new UsersRepository(
      { model: { user: { findFirst } } } as any,
      { model: { session: {} } } as any,
      { model: { userProfile: {} } } as any,
      { model: { userOrganization: {} } } as any,
      { } as any
    );
  });

  it.each([undefined, ''])(
    'returns null for an empty email (%s) without querying',
    async (email) => {
      expect(await repository.getUserByEmail(email as string)).toBeNull();
      expect(findFirst).not.toHaveBeenCalled();
    }
  );
});
