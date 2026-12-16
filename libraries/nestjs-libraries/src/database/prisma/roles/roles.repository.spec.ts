import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RolesRepository } from './roles.repository';

const appRoleModel = {
  findFirst: vi.fn(),
};

const repositoryOf = (model: unknown) => ({ model }) as never;

describe('RolesRepository', () => {
  let repository: RolesRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new RolesRepository(
      repositoryOf({ appRole: appRoleModel }),
      repositoryOf({}),
      repositoryOf({}),
      repositoryOf({})
    );
  });

  describe('getSystemRoleByKey', () => {
    it('resolves only the seeded system template for the key', async () => {
      const role = { id: 'role-admin', key: 'admin' };
      appRoleModel.findFirst.mockResolvedValue(role);

      await expect(repository.getSystemRoleByKey('admin')).resolves.toBe(role);
      expect(appRoleModel.findFirst).toHaveBeenCalledWith({
        where: { organizationId: null, key: 'admin', isSystem: true },
        include: {
          permissions: {
            include: { permission: true },
          },
        },
      });
    });

    it('returns null when the key has no system template', async () => {
      appRoleModel.findFirst.mockResolvedValue(null);

      await expect(repository.getSystemRoleByKey('missing')).resolves.toBeNull();
    });
  });
});
