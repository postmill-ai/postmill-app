import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { DeletionService } from './deletion.service';

function makeTx() {
  const fn = () => vi.fn().mockResolvedValue({ count: 0 });
  // Proxy returns a fresh model object with deleteMany/delete/updateMany for any
  // model accessed, so we don't have to enumerate all ~50 here.
  return new Proxy(
    {},
    {
      get: () => ({ deleteMany: fn(), delete: fn(), updateMany: fn() }),
    }
  ) as any;
}

describe('DeletionService', () => {
  it('deleteOrganization tears down then deletes the org row and audits', async () => {
    const orgDelete = vi.fn().mockResolvedValue({ id: 'org-1' });
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'organization') {
            return { delete: orgDelete };
          }
          return {
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
        },
      }
    ) as any;

    const prisma = {
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const audit = { create: vi.fn().mockResolvedValue({}) } as any;

    const service = new DeletionService(prisma, audit);
    const result = await service.deleteOrganization('org-1', { userId: 'u-1' });

    expect(result).toEqual({ id: 'org-1' });
    expect(orgDelete).toHaveBeenCalledWith({ where: { id: 'org-1' } });
    expect(audit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        action: 'organization.delete',
        entity: 'organization',
      })
    );
  });

  it('erases only orgs the user is the SOLE MEMBER of, leaving shared orgs intact', async () => {
    const memberships = [
      { organizationId: 'org-solo' },
      { organizationId: 'org-shared' },
    ];
    const userDelete = vi.fn().mockResolvedValue({ id: 'u-1' });

    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        // org-shared still has another member → must NOT be torn down; org-solo has none.
        count: vi
          .fn()
          .mockImplementation(({ where }: any) =>
            Promise.resolve(where?.organizationId === 'org-shared' ? 1 : 0)
          ),
      },
      $transaction: vi.fn(async (cb: any) => {
        if (typeof cb === 'function') {
          const tx = new Proxy(
            {},
            {
              get: (_t, prop) => {
                if (prop === 'user') return { delete: userDelete };
                if (prop === 'userOrganization') {
                  return {
                    findMany: vi.fn().mockResolvedValue([]),
                    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
                  };
                }
                if (prop === '$executeRaw') {
                  return vi.fn().mockResolvedValue(1);
                }
                return { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) };
              },
            }
          );
          return cb(tx);
        }
        return [];
      }),
    } as any;
    const audit = { create: vi.fn().mockResolvedValue({}) } as any;

    const service = new DeletionService(prisma, audit);
    // Stub deleteOrganization to isolate the user path.
    const delOrg = vi
      .spyOn(service, 'deleteOrganization')
      .mockResolvedValue({ id: 'org-solo' });

    const result = await service.deleteUser('u-1');

    expect(delOrg).toHaveBeenCalledWith('org-solo', { userId: 'u-1' });
    expect(delOrg).not.toHaveBeenCalledWith('org-shared', expect.anything());
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
    expect(result).toEqual({ id: 'u-1' });
  });

  it('refuses to delete the sole enabled owner of a shared org before deleting anything', async () => {
    const memberships = [
      { organizationId: 'org-solo', disabled: false },
      {
        organizationId: 'org-shared',
        disabled: false,
        roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
        organization: { name: 'Shared Org' },
      },
    ];
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        count: vi.fn().mockImplementation(({ where }: any) => {
          if (where?.roleId === 'role-owner') {
            // No other enabled owner remains after this user leaves.
            return Promise.resolve(0);
          }
          // org-solo has no other member; org-shared has one.
          return Promise.resolve(
            where?.organizationId === 'org-shared' ? 1 : 0
          );
        }),
      },
      $transaction: vi.fn(() => {
        throw new Error('deleteUser must not mutate anything when blocked');
      }),
    } as any;
    const service = new DeletionService(prisma, { create: vi.fn() } as any);
    const delOrg = vi.spyOn(service, 'deleteOrganization');

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toMatch(/last owner/i);
    expect(error.message).toContain('Shared Org');
    expect(delOrg).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('allows deletion when another enabled owner remains in the shared org', async () => {
    const memberships = [
      {
        organizationId: 'org-shared',
        disabled: false,
        roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
      },
    ];
    const userDelete = vi.fn().mockResolvedValue({ id: 'u-1' });
    const txCount = vi.fn().mockResolvedValue(1);
    const txExecuteRaw = vi.fn().mockResolvedValue(1);
    const txMembershipDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'user') return { delete: userDelete };
          if (prop === 'userOrganization') {
            return {
              findMany: vi.fn().mockResolvedValue(memberships),
              count: txCount,
              deleteMany: txMembershipDeleteMany,
            };
          }
          if (prop === '$executeRaw') return txExecuteRaw;
          return { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) };
        },
      }
    ) as any;
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        count: vi.fn().mockResolvedValue(1),
      },
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const service = new DeletionService(prisma, { create: vi.fn() } as any);

    await expect(service.deleteUser('u-1')).resolves.toEqual({ id: 'u-1' });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(txCount).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-shared',
        userId: { not: 'u-1' },
        disabled: false,
        roleId: 'role-owner',
      },
    });
  });

  it('re-checks owners under the owner lock and keeps the account when the other owner left meanwhile', async () => {
    const memberships = [
      {
        organizationId: 'org-shared',
        disabled: false,
        roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
        organization: { name: 'Shared Org' },
      },
    ];
    const userDelete = vi.fn();
    const txMembershipDeleteMany = vi.fn();
    const txCount = vi.fn().mockResolvedValue(0);
    const txExecuteRaw = vi.fn().mockResolvedValue(1);
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'user') return { delete: userDelete };
          if (prop === 'userOrganization') {
            return {
              findMany: vi.fn().mockResolvedValue(memberships),
              count: txCount,
              deleteMany: txMembershipDeleteMany,
            };
          }
          if (prop === '$executeRaw') return txExecuteRaw;
          return { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) };
        },
      }
    ) as any;
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        // The pre-check still sees the other owner; the transaction re-check does not.
        count: vi.fn().mockResolvedValue(1),
      },
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const service = new DeletionService(prisma, { create: vi.fn() } as any);
    const delOrg = vi.spyOn(service, 'deleteOrganization');

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toContain('Shared Org');
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(txMembershipDeleteMany).not.toHaveBeenCalled();
    expect(userDelete).not.toHaveBeenCalled();
    expect(delOrg).not.toHaveBeenCalled();
  });

  it('re-reads the caller under the owner lock and refuses when they became the last Owner meanwhile', async () => {
    const snapshot = [
      {
        organizationId: 'org-shared',
        disabled: false,
        roleRef: { id: 'role-admin', key: 'admin', isSystem: true },
        organization: { name: 'Shared Org' },
      },
    ];
    const locked = [
      {
        ...snapshot[0],
        roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
      },
    ];
    const userDelete = vi.fn();
    const txMembershipDeleteMany = vi.fn();
    const txFindMany = vi.fn().mockResolvedValue(locked);
    const txCount = vi.fn().mockResolvedValue(0);
    const txExecuteRaw = vi.fn().mockResolvedValue(1);
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'user') return { delete: userDelete };
          if (prop === 'userOrganization') {
            return {
              findMany: txFindMany,
              count: txCount,
              deleteMany: txMembershipDeleteMany,
            };
          }
          if (prop === '$executeRaw') return txExecuteRaw;
          return { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) };
        },
      }
    ) as any;
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(snapshot),
        count: vi.fn().mockResolvedValue(1),
      },
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const service = new DeletionService(prisma, { create: vi.fn() } as any);
    const delOrg = vi.spyOn(service, 'deleteOrganization');

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toContain('Shared Org');
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(txFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u-1', organizationId: { in: ['org-shared'] } },
      })
    );
    expect(txMembershipDeleteMany).not.toHaveBeenCalled();
    expect(userDelete).not.toHaveBeenCalled();
    expect(delOrg).not.toHaveBeenCalled();
  });

  it('still erases a sole-member org whose only member is its Owner', async () => {
    const memberships = [
      {
        organizationId: 'org-solo',
        disabled: false,
        roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
        organization: { name: 'Solo Org' },
      },
    ];
    const userDelete = vi.fn().mockResolvedValue({ id: 'u-1' });
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === 'user'
            ? { delete: userDelete }
            : { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      }
    ) as any;
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        // No other members in the org → it is a sole-member org.
        count: vi.fn().mockResolvedValue(0),
      },
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const service = new DeletionService(prisma, { create: vi.fn() } as any);
    const delOrg = vi
      .spyOn(service, 'deleteOrganization')
      .mockResolvedValue({ id: 'org-solo' });

    await expect(service.deleteUser('u-1')).resolves.toEqual({ id: 'u-1' });
    expect(delOrg).toHaveBeenCalledWith('org-solo', { userId: 'u-1' });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
  });

  it('refuses when the only other Owner of the shared org is disabled', async () => {
    const memberships = [
      {
        organizationId: 'org-shared',
        disabled: false,
        roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
        organization: { name: 'Shared Org' },
      },
    ];
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        // Other members exist, but the only other Owner is disabled.
        count: vi
          .fn()
          .mockImplementation(({ where }: any) =>
            Promise.resolve(where?.disabled === false ? 0 : 1)
          ),
      },
      $transaction: vi.fn(() => {
        throw new Error('deleteUser must not mutate anything when blocked');
      }),
    } as any;
    const service = new DeletionService(prisma, { create: vi.fn() } as any);

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toMatch(/last owner/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  describe('deleteUser clears every RESTRICT FK to User before user.delete', () => {
    // Records `model.method` in call order so we can prove ordering.
    function run() {
      const calls: Array<{ op: string; args: any }> = [];
      const tx = new Proxy(
        {},
        {
          get: (_t, model: string) => {
            if (model === '$executeRaw') {
              return vi.fn(async () => 1);
            }
            return new Proxy(
              {},
              {
                get: (_m, method: string) =>
                  vi.fn(async (args: any) => {
                    calls.push({ op: `${model}.${method}`, args });
                    return method === 'findMany' ? [] : { count: 0 };
                  }),
              }
            );
          },
        }
      );
      const prisma = {
        userOrganization: {
          findMany: vi.fn().mockResolvedValue([{ organizationId: 'org-shared' }]),
          count: vi.fn().mockResolvedValue(1),
        },
        $transaction: vi.fn(async (cb: any) => cb(tx)),
      } as any;
      const service = new DeletionService(prisma, { create: vi.fn() } as any);
      return { calls, done: service.deleteUser('u-1') };
    }

    it.each([
      ['federationGrant', { userId: 'u-1' }],
      ['design', { createdById: 'u-1' }],
      ['comments', { userId: 'u-1' }],
      ['postCommentRead', { userId: 'u-1' }],
      ['oAuthAuthorization', { userId: 'u-1' }],
      ['apiKey', { userId: 'u-1' }],
      ['aiDesignerSession', { userId: 'u-1' }],
      ['userOrganization', { userId: 'u-1' }],
    ])('%s.deleteMany is scoped to the user and runs before user.delete', async (model, where) => {
      const { calls, done } = run();
      await done;
      const idx = calls.findIndex(
        (c) => c.op === `${model}.deleteMany` && JSON.stringify(c.args) === JSON.stringify({ where })
      );
      const userDeleteIdx = calls.findIndex((c) => c.op === 'user.delete');
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(userDeleteIdx).toBeGreaterThan(idx);
    });

    it('never deletes DesignVersion rows — they SetNull and survive', async () => {
      const { calls, done } = run();
      await done;
      expect(calls.filter((c) => c.op.startsWith('designVersion.'))).toEqual([]);
    });
  });
});
