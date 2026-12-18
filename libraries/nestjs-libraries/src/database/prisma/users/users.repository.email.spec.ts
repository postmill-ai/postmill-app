import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider } from '@prisma/client';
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
      {} as any
    );
  });

  it('resolves a LOCAL account regardless of email letter case', async () => {
    findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'user-1',
      email: 'person@example.com',
    });

    const user = await repository.getUserByEmail('Person@Example.COM');

    expect(user).toEqual({
      id: 'user-1',
      email: 'person@example.com',
    });
    expect(findFirst).toHaveBeenCalledTimes(2);
    expect(findFirst).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          email: { equals: 'Person@Example.COM', mode: 'insensitive' },
          providerName: Provider.LOCAL,
        },
        orderBy: { createdAt: 'asc' },
      }),
    );
  });

  it('prefers the exact address over an account that differs only by case', async () => {
    findFirst.mockResolvedValueOnce({
      id: 'user-exact',
      email: 'Bob@example.com',
    });

    const user = await repository.getUserByEmail('Bob@example.com');

    expect(user).toEqual({ id: 'user-exact', email: 'Bob@example.com' });
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { email: 'Bob@example.com', providerName: Provider.LOCAL },
      }),
    );
  });

  it.each([
    ['%@example.com', '\\%@example.com'],
    ['a_c@example.com', 'a\\_c@example.com'],
    ['a%b_c@example.com', 'a\\%b\\_c@example.com'],
    ['a\\b@example.com', 'a\\\\b@example.com'],
  ])(
    'escapes LIKE metacharacters in the case-insensitive fallback for %s',
    async (email, escaped) => {
      findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

      await repository.getUserByEmail(email);

      expect(findFirst).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: {
            email: { equals: escaped, mode: 'insensitive' },
            providerName: Provider.LOCAL,
          },
          orderBy: { createdAt: 'asc' },
        }),
      );
    },
  );
});
