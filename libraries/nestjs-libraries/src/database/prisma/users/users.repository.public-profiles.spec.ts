import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(function() { return { model: {} }; }),
}));

import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { UsersRepository } from './users.repository';

describe('UsersRepository public display profiles', () => {
  let repository: UsersRepository;
  let userModel: { findMany: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    userModel = { findMany: vi.fn() };
    const userRepo = new (PrismaRepository as any)();
    userRepo.model = { user: userModel };
    repository = new UsersRepository(userRepo, {} as any, {} as any, {} as any, {} as any);
  });

  it('omits email and returns a null public name by default', async () => {
    userModel.findMany.mockResolvedValue([
      { id: 'u1', profile: { name: null, lastName: null, avatarUrl: null, picture: null } },
    ]);

    const profiles = await repository.getPublicProfilesByIds(['u1']);

    expect(userModel.findMany.mock.calls[0][0].select.email).toBe(false);
    expect(profiles.get('u1')).toEqual({ id: 'u1', name: null, avatarUrl: null });
    expect(profiles.get('u1')).not.toHaveProperty('email');
  });

  it('retains email only for an authorized caller without using it as a name', async () => {
    userModel.findMany.mockResolvedValue([
      {
        id: 'u1',
        email: 'private@example.com',
        profile: { name: null, lastName: null, avatarUrl: null, picture: null },
      },
    ]);

    const profiles = await repository.getPublicProfilesByIds(['u1'], true);

    expect(userModel.findMany.mock.calls[0][0].select.email).toBe(true);
    expect(profiles.get('u1')).toEqual({
      id: 'u1',
      name: null,
      email: 'private@example.com',
      avatarUrl: null,
    });
  });

  it('does not select email or use it as a changelog name', async () => {
    userModel.findMany.mockResolvedValue([{ id: 'u1', profile: { name: null } }]);

    const names = await repository.getNamesByIds(['u1']);

    expect(userModel.findMany.mock.calls[0][0].select).not.toHaveProperty('email');
    expect(names.get('u1')).toBeNull();
  });
});
