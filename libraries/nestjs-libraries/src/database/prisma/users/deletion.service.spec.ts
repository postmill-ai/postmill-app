import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { DeletionService } from './deletion.service';

function makeTx() {
  const fn = () => vi.fn().mockResolvedValue({ count: 0 });
  // Proxy returns a fresh model object with deleteMany/delete/updateMany for any
  // model accessed, so we don't have to enumerate all ~50 here.
  return new Proxy(
    {},
    {
      get: () => ({
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: fn(),
        delete: fn(),
        updateMany: fn(),
      }),
    }
  ) as any;
}

const makeStorageCleanup = () =>
  ({
    queueOrganizationObjects: vi
      .fn()
      .mockResolvedValue({ queued: 0 }),
    processOrganizationTasks: vi
      .fn()
      .mockResolvedValue({ removed: 0, pending: 0 }),
  }) as any;

describe('DeletionService', () => {
  it('deleteOrganization deletes the org row then writes the audit tombstone in the same transaction', async () => {
    const orgDelete = vi.fn().mockResolvedValue({ id: 'org-1' });
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'organization') {
            return { delete: orgDelete };
          }
          return {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
        },
      }
    ) as any;

    const prisma = {
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const audit = { createInTransaction: vi.fn().mockResolvedValue({}) } as any;

    const storageCleanup = makeStorageCleanup();
    const service = new DeletionService(prisma, audit, storageCleanup);
    const result = await service.deleteOrganization('org-1', { userId: 'u-1' });

    expect(result).toEqual({ id: 'org-1' });
    expect(storageCleanup.queueOrganizationObjects).toHaveBeenCalledWith(
      expect.anything(),
      'org-1'
    );
    expect(storageCleanup.processOrganizationTasks).toHaveBeenCalledWith(
      'org-1'
    );
    expect(orgDelete).toHaveBeenCalledWith({ where: { id: 'org-1' } });
    expect(audit.createInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: null,
        action: 'organization.delete',
        entity: 'organization',
        entityId: 'org-1',
        userId: 'u-1',
      })
    );
    // The tombstone is written after the org row is deleted (and never
    // references it), so the deleted-organization FK cannot fail.
    expect(
      audit.createInTransaction.mock.invocationCallOrder[0]
    ).toBeGreaterThan(orgDelete.mock.invocationCallOrder[0]);
  });

  it('rejects the deletion when the audit tombstone cannot be written', async () => {
    const orgDelete = vi.fn().mockResolvedValue({ id: 'org-1' });
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === 'organization'
            ? { delete: orgDelete }
            : {
                findMany: vi.fn().mockResolvedValue([]),
                deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
                updateMany: vi.fn().mockResolvedValue({ count: 0 }),
              },
      }
    ) as any;
    const prisma = {
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const audit = {
      createInTransaction: vi.fn().mockRejectedValue(new Error('audit down')),
    } as any;

    const service = new DeletionService(
      prisma,
      audit,
      makeStorageCleanup()
    );
    await expect(service.deleteOrganization('org-1')).rejects.toThrow(
      'audit down'
    );
  });

  it('deleteOrganization removes analytics shares and org-wide alert rules', async () => {
    const calls: Array<{ op: string; args: any }> = [];
    const tx = new Proxy(
      {},
      {
        get: (_t, model: string) =>
          new Proxy(
            {},
            {
              get: (_m, method: string) =>
                vi.fn(async (args: any) => {
                  calls.push({ op: `${model}.${method}`, args });
                  // #1515 reads orgPortabilityJob.findMany (expects an array);
                  // every other teardown call expects a deleteMany count.
                  return method === 'findMany' ? [] : { count: 0 };
                }),
            }
          ),
      }
    ) as any;
    const prisma = {
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;

    // #1519 moves the erasure audit into the transaction as
    // createInTransaction; keep both so this case holds either way.
    const service = new DeletionService(
      prisma,
      {
        create: vi.fn(),
        createInTransaction: vi.fn(),
      } as any,
      makeStorageCleanup()
    );
    await service.deleteOrganization('org-1');

    const orgWhere = { where: { organizationId: 'org-1' } };
    expect(calls).toContainEqual({
      op: 'analyticsShare.deleteMany',
      args: orgWhere,
    });
    expect(calls).toContainEqual({
      op: 'analyticsAlertRule.deleteMany',
      args: orgWhere,
    });
    const orgDeleteIdx = calls.findIndex((c) => c.op === 'organization.delete');
    expect(calls.findIndex((c) => c.op === 'analyticsShare.deleteMany')).toBeLessThan(orgDeleteIdx);
    expect(calls.findIndex((c) => c.op === 'analyticsAlertRule.deleteMany')).toBeLessThan(orgDeleteIdx);
  });

  it('deleteOrganization removes authorizations targeting the org OAuth apps before deleting the apps', async () => {
    const calls: Array<{ op: string; args: any }> = [];
    const tx = new Proxy(
      {},
      {
        get: (_t, model: string) =>
          new Proxy(
            {},
            {
              get: (_m, method: string) =>
                vi.fn(async (args: any) => {
                  calls.push({ op: `${model}.${method}`, args });
                  return method === 'findMany' ? [] : { count: 0 };
                }),
            }
          ),
      }
    ) as any;
    const prisma = {
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const service = new DeletionService(
      prisma,
      {
        create: vi.fn(),
        createInTransaction: vi.fn(),
      } as any,
      makeStorageCleanup()
    );

    await service.deleteOrganization('org-1');

    const authTargetIdx = calls.findIndex(
      (call) =>
        call.op === 'oAuthAuthorization.deleteMany' &&
        call.args?.where?.oauthApp?.organizationId === 'org-1'
    );
    const appDeleteIdx = calls.findIndex(
      (call) => call.op === 'oAuthApp.deleteMany'
    );
    expect(authTargetIdx).toBeGreaterThanOrEqual(0);
    expect(appDeleteIdx).toBeGreaterThan(authTargetIdx);
  });

  it('releaseOrganizationDeletionClaim drops only a vendor-cancelled claim', async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const service = new DeletionService(
      { organizationDeletionIntent: { deleteMany } } as any,
      {} as any,
      makeStorageCleanup()
    );

    await expect(
      service.releaseOrganizationDeletionClaim('org-1')
    ).resolves.toEqual({ id: 'org-1', released: true });
    expect(deleteMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', vendorCanceledAt: { not: null } },
    });

    deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      service.releaseOrganizationDeletionClaim('org-1')
    ).resolves.toEqual({ id: 'org-1', released: false });
  });

  it('does not remove storage objects when the teardown transaction rolls back', async () => {
    const tx = makeTx();
    const prisma = {
      // Simulate a callback that runs and then fails to commit.
      $transaction: vi.fn(async (cb: any) => {
        await cb(tx);
        throw new Error('commit failed');
      }),
    } as any;
    const audit = { createInTransaction: vi.fn().mockResolvedValue({}) } as any;
    const storageCleanup = makeStorageCleanup();
    const service = new DeletionService(prisma, audit, storageCleanup);

    await expect(
      service.deleteOrganization('org-1', { userId: 'u-1' })
    ).rejects.toThrow('commit failed');

    // Targets were recorded inside the rolled-back transaction...
    expect(storageCleanup.queueOrganizationObjects).toHaveBeenCalledWith(
      expect.anything(),
      'org-1'
    );
    // ...but no object was removed after the rollback.
    expect(storageCleanup.processOrganizationTasks).not.toHaveBeenCalled();
  });

  it('erases only orgs the user is the SOLE MEMBER of, leaving shared orgs intact', async () => {
    const memberships = [
      { organizationId: 'org-solo' },
      { organizationId: 'org-shared' },
    ];
    const userDelete = vi.fn().mockResolvedValue({ id: 'u-1' });
    const orgDelete = vi.fn().mockResolvedValue({ id: 'org-solo' });
    const txOtherMemberCount = vi.fn().mockResolvedValue(0);
    const txQueryRaw = vi.fn().mockResolvedValue([]);
    const txExecuteRaw = vi.fn().mockResolvedValue(1);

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
                if (prop === '$queryRaw') return txQueryRaw;
                if (prop === '$executeRaw') return txExecuteRaw;
                if (prop === 'user') return { delete: userDelete };
                if (prop === 'organization') return { delete: orgDelete };
                if (prop === 'userOrganization') {
                  return {
                    count: txOtherMemberCount,
                    findMany: vi.fn().mockResolvedValue([]),
                    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
                  };
                }
                return {
                  findMany: vi.fn().mockResolvedValue([]),
                  deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
                  updateMany: vi.fn().mockResolvedValue({ count: 0 }),
                };
              },
            }
          );
          return cb(tx);
        }
        return [];
      }),
    } as any;
    const audit = { createInTransaction: vi.fn().mockResolvedValue({}) } as any;

    const storageCleanup = makeStorageCleanup();
    const service = new DeletionService(prisma, audit, storageCleanup);

    const result = await service.deleteUser('u-1');

    expect(txQueryRaw).toHaveBeenCalledTimes(1);
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(orgDelete).toHaveBeenCalledTimes(1);
    expect(orgDelete).toHaveBeenCalledWith({ where: { id: 'org-solo' } });
    expect(orgDelete).not.toHaveBeenCalledWith({ where: { id: 'org-shared' } });
    expect(storageCleanup.processOrganizationTasks).toHaveBeenCalledTimes(1);
    expect(storageCleanup.processOrganizationTasks).toHaveBeenCalledWith(
      'org-solo'
    );
    expect(audit.createInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 'u-1',
        action: 'organization.delete',
        entityId: 'org-solo',
      })
    );
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
    expect(result).toEqual({ id: 'u-1' });
  });

  it('keeps an organization when another member joins after the sole-member scan', async () => {
    const userDelete = vi.fn().mockResolvedValue({ id: 'u-1' });
    const userOrgDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
    const otherMemberCount = vi.fn().mockResolvedValue(1);
    const queryRaw = vi.fn().mockResolvedValue([]);
    const executeRaw = vi.fn().mockResolvedValue(1);
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === '$queryRaw') return queryRaw;
          if (prop === '$executeRaw') return executeRaw;
          if (prop === 'user') return { delete: userDelete };
          if (prop === 'userOrganization') {
            return {
              count: otherMemberCount,
              deleteMany: userOrgDeleteMany,
              findMany: vi.fn().mockResolvedValue([]),
            };
          }
          return {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
        },
      }
    ) as any;
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue([{ organizationId: 'org-solo' }]),
        count: vi.fn().mockResolvedValue(0),
      },
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const audit = {
      create: vi.fn(),
      createInTransaction: vi.fn(),
    } as any;
    const service = new DeletionService(
      prisma,
      audit,
      makeStorageCleanup()
    );

    const result = await service.deleteUser('u-1');

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(otherMemberCount).toHaveBeenCalledWith({
      where: { organizationId: 'org-solo', userId: { not: 'u-1' } },
    });
    expect(audit.createInTransaction).not.toHaveBeenCalled();
    expect(userOrgDeleteMany).toHaveBeenCalledWith({ where: { userId: 'u-1' } });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
    expect(result).toEqual({ id: 'u-1' });
  });

  it('requires another Owner of an organization a member joined after the sole-member scan', async () => {
    const membership = {
      organizationId: 'org-solo',
      disabled: false,
      roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
      organization: { name: 'Solo Org' },
    };
    const userDelete = vi.fn();
    const userOrgDeleteMany = vi.fn();
    const otherMemberCount = vi
      .fn()
      .mockImplementation(({ where }: any) =>
        Promise.resolve(where?.roleRef?.key === 'owner' ? 0 : 1)
      );
    const queryRaw = vi.fn().mockResolvedValue([]);
    const executeRaw = vi.fn().mockResolvedValue(1);
    const lockedMemberships = vi.fn().mockResolvedValue([membership]);
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === '$queryRaw') return queryRaw;
          if (prop === '$executeRaw') return executeRaw;
          if (prop === 'user') return { delete: userDelete };
          if (prop === 'userOrganization') {
            return {
              count: otherMemberCount,
              deleteMany: userOrgDeleteMany,
              findMany: lockedMemberships,
            };
          }
          return {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
        },
      }
    ) as any;
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue([membership]),
        count: vi.fn().mockResolvedValue(0),
      },
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const service = new DeletionService(
      prisma,
      { create: vi.fn(), createInTransaction: vi.fn() } as any,
      makeStorageCleanup()
    );

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toContain('Solo Org');
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(userOrgDeleteMany).not.toHaveBeenCalled();
    expect(userDelete).not.toHaveBeenCalled();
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
          if (where?.roleRef?.key === 'owner') {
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
    const service = new DeletionService(
      prisma,
      { create: vi.fn() } as any,
      makeStorageCleanup()
    );

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toMatch(/last owner/i);
    expect(error.message).toContain('Shared Org');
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
          return {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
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
    const service = new DeletionService(
      prisma,
      { create: vi.fn() } as any,
      makeStorageCleanup()
    );

    await expect(service.deleteUser('u-1')).resolves.toEqual({ id: 'u-1' });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(txCount).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-shared',
        userId: { not: 'u-1' },
        disabled: false,
        roleRef: { organizationId: null, key: 'owner', isSystem: true },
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
          return {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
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

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toContain('Shared Org');
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(txMembershipDeleteMany).not.toHaveBeenCalled();
    expect(userDelete).not.toHaveBeenCalled();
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
          return {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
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
    const orgDelete = vi.fn().mockResolvedValue({ id: 'org-solo' });
    const txQueryRaw = vi.fn().mockResolvedValue([]);
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === '$queryRaw') return txQueryRaw;
          if (prop === 'user') return { delete: userDelete };
          if (prop === 'organization') return { delete: orgDelete };
          if (prop === 'userOrganization') {
            return {
              count: vi.fn().mockResolvedValue(0),
              findMany: vi.fn().mockResolvedValue([]),
              deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
            };
          }
          return {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
        },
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
    const audit = { createInTransaction: vi.fn().mockResolvedValue({}) } as any;
    const storageCleanup = makeStorageCleanup();
    const service = new DeletionService(prisma, audit, storageCleanup);

    await expect(service.deleteUser('u-1')).resolves.toEqual({ id: 'u-1' });
    expect(txQueryRaw).toHaveBeenCalledTimes(1);
    expect(orgDelete).toHaveBeenCalledWith({ where: { id: 'org-solo' } });
    expect(audit.createInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 'u-1',
        action: 'organization.delete',
        entityId: 'org-solo',
      })
    );
    expect(storageCleanup.processOrganizationTasks).toHaveBeenCalledWith(
      'org-solo'
    );
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
  });

  it('rolls back every organization when a shared-org owner check fails after a sole-member org was locked', async () => {
    const memberships = [
      {
        organizationId: 'org-solo',
        disabled: false,
        roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
        organization: { name: 'Solo Org' },
      },
      {
        organizationId: 'org-shared',
        disabled: false,
        roleRef: { id: 'role-owner', key: 'owner', isSystem: true },
        organization: { name: 'Shared Org' },
      },
    ];
    const userDelete = vi.fn();
    const orgDelete = vi.fn();
    const txDeletes = vi.fn().mockResolvedValue({ count: 0 });
    const audit = { createInTransaction: vi.fn() };
    const storageCleanup = makeStorageCleanup();
    const txQueryRaw = vi.fn().mockResolvedValue([]);
    const txExecuteRaw = vi.fn().mockResolvedValue(1);
    const txCount = vi.fn().mockImplementation(({ where }: any) => {
      if (where?.roleRef?.key === 'owner') {
        // The other shared owner was removed/demoted before the locked recheck.
        return Promise.resolve(0);
      }
      if (where?.organizationId === 'org-solo') {
        // Still a sole-member org under the membership lock.
        return Promise.resolve(0);
      }
      return Promise.resolve(1);
    });
    const tx = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === '$queryRaw') return txQueryRaw;
          if (prop === '$executeRaw') return txExecuteRaw;
          if (prop === 'user') return { delete: userDelete };
          if (prop === 'organization') return { delete: orgDelete };
          if (prop === 'userOrganization') {
            return {
              count: txCount,
              findMany: vi.fn().mockResolvedValue([memberships[1]]),
              deleteMany: txDeletes,
            };
          }
          return {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: txDeletes,
            delete: vi.fn(),
          };
        },
      }
    ) as any;
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        count: vi.fn().mockImplementation(({ where }: any) => {
          if (where?.roleRef?.key === 'owner') {
            // The unlocked pre-check still sees the other enabled shared owner.
            return Promise.resolve(1);
          }
          return Promise.resolve(where?.organizationId === 'org-shared' ? 1 : 0);
        }),
      },
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const service = new DeletionService(prisma, audit as any, storageCleanup);

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.message).toContain('Shared Org');
    // One serialized transactional workflow: membership lock for the sole
    // candidate, then the owner lock before any teardown or user write.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(txQueryRaw).toHaveBeenCalledTimes(1);
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(orgDelete).not.toHaveBeenCalled();
    expect(txDeletes).not.toHaveBeenCalled();
    expect(userDelete).not.toHaveBeenCalled();
    expect(audit.createInTransaction).not.toHaveBeenCalled();
    expect(storageCleanup.processOrganizationTasks).not.toHaveBeenCalled();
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
    const service = new DeletionService(
      prisma,
      { create: vi.fn() } as any,
      makeStorageCleanup()
    );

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
      const service = new DeletionService(
        prisma,
        { create: vi.fn() } as any,
        makeStorageCleanup()
      );
      return { calls, done: service.deleteUser('u-1') };
    }

    it.each([
      ['federationGrant', { userId: 'u-1' }],
      ['design', { createdById: 'u-1' }],
      ['designBatch', { createdById: 'u-1' }],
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

  describe('organization portability spool cleanup', () => {
    const makeSpoolFile = () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'deletion-spool-'));
      const file = path.join(dir, 'job.zip');
      writeFileSync(file, 'encrypted archive', { mode: 0o600 });
      return { dir, file };
    };

    it("removes an organization's spooled archives after its jobs cascade", async () => {
      const { dir, file } = makeSpoolFile();
      try {
        const jobDelete = vi.fn().mockResolvedValue({ count: 1 });
        const tx = new Proxy(
          {},
          {
            get: (_t, prop) => {
              if (prop === 'organization') return { delete: vi.fn() };
              if (prop === 'orgPortabilityJob') {
                return {
                  findMany: vi.fn().mockResolvedValue([{ spoolPath: file }, { spoolPath: null }]),
                  deleteMany: jobDelete,
                };
              }
              return {
                findMany: vi.fn().mockResolvedValue([]),
                deleteMany: vi.fn(),
                updateMany: vi.fn().mockResolvedValue({ count: 0 }),
              };
            },
          }
        ) as any;
        const prisma = { $transaction: vi.fn(async (cb: any) => cb(tx)) } as any;
        const service = new DeletionService(
          prisma,
          { createInTransaction: vi.fn() } as any,
          makeStorageCleanup()
        );

        await service.deleteOrganization('org-1', { userId: 'u-1' });

        expect(jobDelete).toHaveBeenCalledWith({ where: { organizationId: 'org-1' } });
        expect(existsSync(file)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('keeps the archive when the organization transaction rolls back', async () => {
      const { dir, file } = makeSpoolFile();
      try {
        const prisma = {
          $transaction: vi.fn().mockRejectedValue(new Error('rollback')),
        } as any;
        const service = new DeletionService(
          prisma,
          { create: vi.fn() } as any,
          makeStorageCleanup()
        );

        await expect(service.deleteOrganization('org-1')).rejects.toThrow('rollback');
        expect(existsSync(file)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('removes archives owned by a user who is deleted from a shared organization', async () => {
      const { dir, file } = makeSpoolFile();
      try {
        const jobFindMany = vi.fn().mockResolvedValue([{ spoolPath: file }]);
        const jobDelete = vi.fn().mockResolvedValue({ count: 1 });
        const userDelete = vi.fn().mockResolvedValue({ id: 'u-1' });
        const tx = new Proxy(
          {},
          {
            get: (_t, prop) => {
              if (prop === 'user') return { delete: userDelete };
              if (prop === 'orgPortabilityJob') {
                return { findMany: jobFindMany, deleteMany: jobDelete };
              }
              if (prop === '$executeRaw') return vi.fn().mockResolvedValue(1);
              return { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() };
            },
          }
        ) as any;
        const prisma = {
          userOrganization: {
            findMany: vi.fn().mockResolvedValue([{ organizationId: 'org-shared' }]),
            count: vi.fn().mockResolvedValue(1),
          },
          $transaction: vi.fn(async (cb: any) => cb(tx)),
        } as any;
        const service = new DeletionService(
          prisma,
          { create: vi.fn() } as any,
          makeStorageCleanup()
        );

        await service.deleteUser('u-1');

        expect(jobFindMany).toHaveBeenCalledWith({
          where: { ownerId: 'u-1' },
          select: { spoolPath: true },
        });
        expect(jobDelete).toHaveBeenCalledWith({ where: { ownerId: 'u-1' } });
        expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
        expect(existsSync(file)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('keeps the legacy-visible org receipt and never deletes the permanent lifetime-code tombstone', async () => {
    const calls: Array<{ op: string; args: any }> = [];
    const tx = new Proxy(
      {},
      {
        get: (_t, model: string) =>
          new Proxy(
            {},
            {
              get: (_m, method: string) =>
                vi.fn(async (args: any) => {
                  calls.push({ op: `${model}.${method}`, args });
                  return method === 'findMany' ? [] : { count: 0 };
                }),
            }
          ),
      }
    );
    const prisma = {
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    } as any;
    const service = new DeletionService(
      prisma,
      {
        create: vi.fn(),
        createInTransaction: vi.fn(),
      } as any,
      makeStorageCleanup()
    );

    await service.deleteOrganization('org-1');

    expect(calls).toContainEqual({
      op: 'usedCodes.updateMany',
      args: { where: { orgId: 'org-1' }, data: { orgId: null } },
    });
    expect(calls.filter((c) => c.op === 'usedCodes.deleteMany')).toEqual([]);
    expect(calls.filter((c) => c.op.startsWith('redeemedLifetimeCode.'))).toEqual(
      [],
    );
    expect(calls).toContainEqual({
      op: 'organization.delete',
      args: { where: { id: 'org-1' } },
    });
  });

  function makeIntentDelegate(overrides: Record<string, any> = {}) {
    return {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([]),
      ...overrides,
    };
  }

  function makeUserDeleteTx(options: {
    otherMemberCount?: number;
    userDelete?: any;
    orgDelete?: any;
    intent?: any;
  } = {}) {
    const userDelete = options.userDelete ?? vi.fn().mockResolvedValue({ id: 'u-1' });
    const orgDelete = options.orgDelete ?? vi.fn().mockResolvedValue({ id: 'org-solo' });
    const intent = options.intent ?? makeIntentDelegate();
    const otherMemberCount = options.otherMemberCount ?? 0;
    return new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'user') return { delete: userDelete };
          if (prop === 'organization') return { delete: orgDelete };
          if (prop === 'userOrganization') {
            return {
              count: vi.fn().mockResolvedValue(otherMemberCount),
              findMany: vi.fn().mockResolvedValue([]),
              deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
            };
          }
          if (prop === 'organizationDeletionIntent') return intent;
          if (prop === '$queryRaw') return vi.fn().mockResolvedValue([]);
          if (prop === '$executeRaw') return vi.fn().mockResolvedValue(1);
          return {
            findMany: vi.fn().mockResolvedValue([]),
            delete: vi.fn().mockResolvedValue({ id: 'row' }),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          };
        },
      }
    ) as any;
  }

  it('preflights the vendor plan, records the intent, then cancels before the organization teardown transaction', async () => {
    const events: string[] = [];
    const intent = makeIntentDelegate();
    const plan = {
      organizationId: 'org-1',
      providerId: 'stripe',
      customerRef: 'cus_1',
      capability: {},
      subscription: {
        id: 'sub-row-1',
        provider: 'stripe',
        providerSubscriptionRef: 'sub_old',
        identifier: 'purchase-old',
      },
    };
    const payments = {
      prepareOrganizationDeletion: vi.fn(async (orgId: string) => {
        events.push(`prepare:${orgId}`);
        return plan;
      }),
      cancelPreparedOrganizationDeletion: vi.fn(async (cancelPlan: any) => {
        events.push(`cancel:${cancelPlan.organizationId}`);
      }),
    } as any;
    const tx = makeTx();
    const prisma = {
      organizationDeletionIntent: intent,
      $transaction: vi.fn(async (cb: any) => {
        events.push('transaction');
        return cb(tx);
      }),
    } as any;
    const audit = { createInTransaction: vi.fn().mockResolvedValue({}) } as any;
    const service = new DeletionService(
      prisma,
      audit,
      makeStorageCleanup(),
      payments
    );

    await service.deleteOrganization('org-1', { userId: 'u-1' });

    expect(payments.prepareOrganizationDeletion).toHaveBeenCalledWith('org-1', null);
    expect(intent.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-1' },
        create: expect.objectContaining({
          provider: 'stripe',
          customerRef: 'cus_1',
        }),
      })
    );
    expect(intent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'vendor_canceled',
          vendorCanceledAt: expect.any(Date),
          canceledSubscriptionId: 'sub-row-1',
          canceledSubscriptionProvider: 'stripe',
          canceledSubscriptionRef: 'sub_old',
          canceledSubscriptionIdentifier: 'purchase-old',
        }),
      })
    );
    expect(payments.cancelPreparedOrganizationDeletion).toHaveBeenCalledWith(plan);
    expect(events).toEqual([
      'prepare:org-1',
      'cancel:org-1',
      'transaction',
    ]);
    expect(events.indexOf('cancel:org-1')).toBeLessThan(
      events.indexOf('transaction')
    );
    expect(intent.upsert.mock.invocationCallOrder[0]).toBeLessThan(
      payments.cancelPreparedOrganizationDeletion.mock.invocationCallOrder[0]
    );
    expect(
      payments.cancelPreparedOrganizationDeletion.mock.invocationCallOrder[0]
    ).toBeLessThan(prisma.$transaction.mock.invocationCallOrder[0]);
  });

  it('leaves the organization intact and clears the claim when the vendor cancellation fails', async () => {
    const intent = makeIntentDelegate();
    const payments = {
      prepareOrganizationDeletion: vi.fn().mockResolvedValue({
        organizationId: 'org-1',
        providerId: 'stripe',
        customerRef: 'cus_1',
        capability: {},
      }),
      cancelPreparedOrganizationDeletion: vi
        .fn()
        .mockRejectedValue(new HttpException('vendor down', 400)),
    } as any;
    const prisma = {
      organizationDeletionIntent: intent,
      $transaction: vi.fn(),
    } as any;
    const audit = { createInTransaction: vi.fn() } as any;
    const service = new DeletionService(
      prisma,
      audit,
      makeStorageCleanup(),
      payments
    );

    await expect(service.deleteOrganization('org-1')).rejects.toThrow(
      'vendor down'
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(audit.createInTransaction).not.toHaveBeenCalled();
    expect(intent.deleteMany).toHaveBeenCalledWith({
      where: { organizationId: { in: ['org-1'] }, vendorCanceledAt: null },
    });
  });

  it('keeps the durable cancellation intent and directs a retry when the local teardown fails after cancellation', async () => {
    const intent = makeIntentDelegate();
    const payments = {
      prepareOrganizationDeletion: vi.fn().mockResolvedValue({
        organizationId: 'org-1',
        providerId: 'stripe',
        customerRef: 'cus_1',
        capability: {},
      }),
      cancelPreparedOrganizationDeletion: vi.fn().mockResolvedValue(undefined),
    } as any;
    const prisma = {
      organizationDeletionIntent: intent,
      $transaction: vi.fn().mockRejectedValue(new Error('database unavailable')),
    } as any;
    const service = new DeletionService(
      prisma,
      { createInTransaction: vi.fn() } as any,
      makeStorageCleanup(),
      payments
    );

    const error = await service.deleteOrganization('org-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.message).toContain('local deletion failed: database unavailable');
    expect(error.message).toContain('Retry deleting the organization');
    expect(intent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: { in: ['org-1'] } },
        data: { lastError: 'database unavailable' },
      })
    );
    expect(intent.deleteMany).not.toHaveBeenCalled();
  });

  it('resumes a failed deletion from its durable intent without requiring a second vendor cancellation', async () => {
    const events: string[] = [];
    const intent = makeIntentDelegate({
      findUnique: vi.fn().mockResolvedValue({
        provider: 'stripe',
        customerRef: 'cus_1',
        vendorCanceledAt: new Date('2026-12-19T00:00:00Z'),
      }),
    });
    const payments = {
      prepareOrganizationDeletion: vi.fn(async () => {
        events.push('prepare');
        return null;
      }),
      cancelPreparedOrganizationDeletion: vi.fn(),
    } as any;
    const prisma = {
      organizationDeletionIntent: intent,
      $transaction: vi.fn(async (cb: any) => {
        events.push('transaction');
        return cb(makeTx());
      }),
    } as any;
    const service = new DeletionService(
      prisma,
      { createInTransaction: vi.fn() } as any,
      makeStorageCleanup(),
      payments
    );

    await expect(service.deleteOrganization('org-1')).resolves.toEqual({
      id: 'org-1',
    });

    expect(payments.prepareOrganizationDeletion).toHaveBeenCalledWith('org-1', {
      provider: 'stripe',
      customerRef: 'cus_1',
    });
    expect(payments.cancelPreparedOrganizationDeletion).not.toHaveBeenCalled();
    expect(events).toEqual(['prepare', 'transaction']);
  });

  it('claims each sole-member organization, preflights and cancels before the teardown transaction', async () => {
    const memberships = [{ organizationId: 'org-solo' }];
    const events: string[] = [];
    const plan = {
      organizationId: 'org-solo',
      providerId: 'stripe',
      customerRef: 'cus_solo',
      capability: {},
      subscription: {
        id: 'sub-solo-row',
        provider: 'stripe',
        providerSubscriptionRef: 'sub_solo_old',
        identifier: 'purchase_solo_old',
      },
    };
    const payments = {
      prepareOrganizationDeletion: vi.fn(async (orgId: string) => {
        events.push(`prepare:${orgId}`);
        return plan;
      }),
      cancelPreparedOrganizationDeletion: vi.fn(async (cancelPlan: any) => {
        events.push(`cancel:${cancelPlan.organizationId}`);
      }),
    } as any;
    const claimTx = makeUserDeleteTx();
    const teardownTx = makeUserDeleteTx();
    const transactionTxs = [claimTx, teardownTx];
    const prismaIntent = makeIntentDelegate({
      findMany: vi.fn().mockResolvedValue([
        {
          organizationId: 'org-solo',
          provider: null,
          customerRef: null,
          vendorCanceledAt: null,
        },
      ]),
    });
    let txIndex = 0;
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        count: vi.fn().mockResolvedValue(0),
      },
      organizationDeletionIntent: prismaIntent,
      $transaction: vi.fn(async (cb: any) => {
        events.push('transaction');
        const tx = transactionTxs[txIndex++];
        return cb(tx);
      }),
    } as any;
    const service = new DeletionService(
      prisma,
      { create: vi.fn(), createInTransaction: vi.fn() } as any,
      makeStorageCleanup(),
      payments
    );

    await expect(service.deleteUser('u-1')).resolves.toEqual({ id: 'u-1' });
    expect(payments.prepareOrganizationDeletion).toHaveBeenCalledWith(
      'org-solo',
      null
    );
    expect(payments.cancelPreparedOrganizationDeletion).toHaveBeenCalledWith(plan);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      'transaction',
      'prepare:org-solo',
      'cancel:org-solo',
      'transaction',
    ]);
    expect(prismaIntent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'vendor_canceled',
          vendorCanceledAt: expect.any(Date),
          canceledSubscriptionId: 'sub-solo-row',
          canceledSubscriptionProvider: 'stripe',
          canceledSubscriptionRef: 'sub_solo_old',
          canceledSubscriptionIdentifier: 'purchase_solo_old',
        }),
      })
    );
    expect(claimTx.organizationDeletionIntent.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org-solo' } })
    );
  });

  it('leaves a sole-member subscription uncancelled when another member joins after the sole-member scan', async () => {
    const memberships = [{ organizationId: 'org-solo' }];
    const payments = {
      prepareOrganizationDeletion: vi.fn(),
      cancelPreparedOrganizationDeletion: vi.fn(),
    } as any;
    // The pre-scan saw no other member; the authoritative recheck under the
    // membership lock sees the join, so the org survives untouched.
    const claimTx = makeUserDeleteTx({ otherMemberCount: 1 });
    const teardownTx = makeUserDeleteTx({ otherMemberCount: 1 });
    const txs = [claimTx, teardownTx];
    let txIndex = 0;
    const intent = makeIntentDelegate();
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        count: vi.fn().mockResolvedValue(0),
      },
      organizationDeletionIntent: intent,
      $transaction: vi.fn(async (cb: any) => cb(txs[txIndex++])),
    } as any;
    const service = new DeletionService(
      prisma,
      { create: vi.fn(), createInTransaction: vi.fn() } as any,
      makeStorageCleanup(),
      payments
    );

    await expect(service.deleteUser('u-1')).resolves.toEqual({ id: 'u-1' });

    expect(payments.prepareOrganizationDeletion).not.toHaveBeenCalled();
    expect(payments.cancelPreparedOrganizationDeletion).not.toHaveBeenCalled();
    expect(intent.upsert).not.toHaveBeenCalled();
  });

  it('keeps earlier organizations untouched when a later organization fails preflight', async () => {
    const memberships = [
      { organizationId: 'org-a' },
      { organizationId: 'org-b' },
    ];
    const plan = {
      organizationId: 'org-a',
      providerId: 'stripe',
      customerRef: 'cus_a',
      capability: {},
    };
    const payments = {
      prepareOrganizationDeletion: vi
        .fn()
        .mockImplementation(async (orgId: string) => {
          if (orgId === 'org-a') return plan;
          throw new HttpException('org-b stripe is no longer configured', 400);
        }),
      cancelPreparedOrganizationDeletion: vi.fn(),
    } as any;
    const claimTx = makeUserDeleteTx();
    const teardownTx = makeUserDeleteTx();
    const txs = [claimTx, teardownTx];
    let txIndex = 0;
    const intent = makeIntentDelegate({
      findMany: vi.fn().mockResolvedValue([
        { organizationId: 'org-a', provider: null, customerRef: null, vendorCanceledAt: null },
        { organizationId: 'org-b', provider: null, customerRef: null, vendorCanceledAt: null },
      ]),
    });
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        count: vi.fn().mockResolvedValue(0),
      },
      organizationDeletionIntent: intent,
      $transaction: vi.fn(async (cb: any) => cb(txs[txIndex++])),
    } as any;
    const service = new DeletionService(
      prisma,
      { create: vi.fn(), createInTransaction: vi.fn() } as any,
      makeStorageCleanup(),
      payments
    );

    await expect(service.deleteUser('u-1')).rejects.toThrow(
      'org-b stripe is no longer configured'
    );

    expect(payments.prepareOrganizationDeletion).toHaveBeenCalledTimes(2);
    expect(payments.cancelPreparedOrganizationDeletion).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(intent.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: { in: ['org-a', 'org-b'] },
        vendorCanceledAt: null,
      },
    });
  });

  it('reports the durable intents when a later vendor cancellation fails after an earlier one succeeded', async () => {
    const memberships = [
      { organizationId: 'org-a' },
      { organizationId: 'org-b' },
    ];
    const planA = {
      organizationId: 'org-a',
      providerId: 'stripe',
      customerRef: 'cus_a',
      capability: {},
    };
    const planB = {
      organizationId: 'org-b',
      providerId: 'stripe',
      customerRef: 'cus_b',
      capability: {},
    };
    const payments = {
      prepareOrganizationDeletion: vi.fn(async (orgId: string) =>
        orgId === 'org-a' ? planA : planB
      ),
      cancelPreparedOrganizationDeletion: vi.fn(async (plan: any) => {
        if (plan.organizationId === 'org-b') {
          throw new HttpException('stripe unavailable', 400);
        }
      }),
    } as any;
    const claimTx = makeUserDeleteTx();
    const teardownTx = makeUserDeleteTx();
    const txs = [claimTx, teardownTx];
    let txIndex = 0;
    const intent = makeIntentDelegate({
      findMany: vi.fn().mockResolvedValue([
        { organizationId: 'org-a', provider: null, customerRef: null, vendorCanceledAt: null },
        { organizationId: 'org-b', provider: null, customerRef: null, vendorCanceledAt: null },
      ]),
    });
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        count: vi.fn().mockResolvedValue(0),
      },
      organizationDeletionIntent: intent,
      $transaction: vi.fn(async (cb: any) => cb(txs[txIndex++])),
    } as any;
    const service = new DeletionService(
      prisma,
      { create: vi.fn(), createInTransaction: vi.fn() } as any,
      makeStorageCleanup(),
      payments
    );

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.message).toContain('stripe unavailable');
    expect(error.message).toContain('already completed for organization(s) org-a');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // The bulk clear covers every claimed org but keeps org-a's confirmed
    // cancellation (vendorCanceledAt is non-null); org-b's failed claim clears.
    expect(intent.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: { in: ['org-a', 'org-b'] },
        vendorCanceledAt: null,
      },
    });
    expect(intent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a' },
        data: expect.objectContaining({
          status: 'vendor_canceled',
          vendorCanceledAt: expect.any(Date),
        }),
      })
    );
  });

  it('clears every uncancelled claim when the first of several vendor cancellations fails', async () => {
    const memberships = [
      { organizationId: 'org-a' },
      { organizationId: 'org-b' },
      { organizationId: 'org-c' },
    ];
    const payments = {
      prepareOrganizationDeletion: vi
        .fn()
        .mockImplementation(async (orgId: string) =>
          orgId === 'org-c'
            ? null
            : {
                organizationId: orgId,
                providerId: 'stripe',
                customerRef: `cus_${orgId}`,
                capability: {},
              }
        ),
      cancelPreparedOrganizationDeletion: vi
        .fn()
        .mockRejectedValue(new HttpException('stripe unavailable', 400)),
    } as any;
    const claimTx = makeUserDeleteTx();
    const teardownTx = makeUserDeleteTx();
    const txs = [claimTx, teardownTx];
    let txIndex = 0;
    const intent = makeIntentDelegate({
      findMany: vi.fn().mockResolvedValue([
        { organizationId: 'org-a', provider: null, customerRef: null, vendorCanceledAt: null },
        { organizationId: 'org-b', provider: null, customerRef: null, vendorCanceledAt: null },
        { organizationId: 'org-c', provider: null, customerRef: null, vendorCanceledAt: null },
      ]),
    });
    const prisma = {
      userOrganization: {
        findMany: vi.fn().mockResolvedValue(memberships),
        count: vi.fn().mockResolvedValue(0),
      },
      organizationDeletionIntent: intent,
      $transaction: vi.fn(async (cb: any) => cb(txs[txIndex++])),
    } as any;
    const service = new DeletionService(
      prisma,
      { create: vi.fn(), createInTransaction: vi.fn() } as any,
      makeStorageCleanup(),
      payments
    );

    const error = await service.deleteUser('u-1').catch((err) => err);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.message).toContain('stripe unavailable');
    expect(error.message).not.toContain('already completed');
    expect(payments.cancelPreparedOrganizationDeletion).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(intent.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: { in: ['org-a', 'org-b', 'org-c'] },
        vendorCanceledAt: null,
      },
    });
    expect(intent.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'vendor_canceled' }),
      })
    );
  });
});
