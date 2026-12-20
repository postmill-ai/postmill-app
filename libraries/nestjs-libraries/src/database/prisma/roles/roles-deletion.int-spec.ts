import { inject } from 'vitest';
import { ConflictException } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { RolesRepository } from './roles.repository';
import { RolesService } from './roles.service';

// Regression coverage for KAN-2788: deleting a custom role that still has
// members must be refused instead of letting ON DELETE SET NULL strip their
// role (which KAN-2377 would then resolve to Member).
describe('custom role deletion with members (integration)', () => {
  const prisma = getTestPrisma(inject('dbUrl'));
  const prismaService = prisma as unknown as PrismaService;
  const rolesRepository = new RolesRepository(
    new PrismaRepository<'appRole'>(prismaService),
    new PrismaRepository<'permission'>(prismaService),
    new PrismaRepository<'appRolePermission'>(prismaService),
    new PrismaRepository<'userOrganization'>(prismaService),
    new PrismaTransaction(prismaService)
  );
  const rolesService = new RolesService(rolesRepository, {
    create: async () => ({}),
  } as any);

  const createdOrgIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdRoleIds: string[] = [];

  const seedRoleAndMember = async (
    label: string,
    options: { disabled?: boolean } = {}
  ) => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}-${label}`;
    const organization = await prisma.organization.create({
      data: { name: `Role deletion ${suffix}` },
    });
    createdOrgIds.push(organization.id);

    const role = await prisma.appRole.create({
      data: {
        organizationId: organization.id,
        key: `client-readonly-${label}`,
        name: `Client readonly ${label}`,
        isSystem: false,
      },
    });
    createdRoleIds.push(role.id);

    const user = await prisma.user.create({
      data: {
        email: `role-deletion-${suffix}@example.test`,
        providerName: 'LOCAL',
        activated: true,
      },
    });
    createdUserIds.push(user.id);

    await prisma.userOrganization.create({
      data: {
        userId: user.id,
        organizationId: organization.id,
        roleId: role.id,
        disabled: options.disabled ?? false,
      },
    });

    return { organization, role, user };
  };

  afterEach(async () => {
    if (createdOrgIds.length) {
      await prisma.userOrganization.deleteMany({
        where: { organizationId: { in: createdOrgIds } },
      });
    }
    if (createdRoleIds.length) {
      await prisma.appRole.deleteMany({
        where: { id: { in: createdRoleIds } },
      });
    }
    if (createdOrgIds.length) {
      await prisma.organization.deleteMany({
        where: { id: { in: createdOrgIds } },
      });
    }
    if (createdUserIds.length) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    createdOrgIds.length = 0;
    createdUserIds.length = 0;
    createdRoleIds.length = 0;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('refuses deleting a role with an enabled member and leaves their roleId intact', async () => {
    const { organization, role, user } = await seedRoleAndMember('enabled');

    const error = await rolesService
      .deleteRole(organization.id, role.id)
      .then(() => null)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error).toMatchObject({
      status: 409,
      message:
        'Cannot delete a role that is assigned to 1 member. Reassign them to another role first.',
    });

    const storedRole = await prisma.appRole.findUnique({
      where: { id: role.id },
      select: { id: true },
    });
    const membership = await prisma.userOrganization.findUnique({
      where: {
        userId_organizationId: { userId: user.id, organizationId: organization.id },
      },
      select: { roleId: true },
    });

    expect(storedRole).not.toBeNull();
    expect(membership?.roleId).toBe(role.id);
  });

  it('refuses deleting a role referenced only by a disabled membership', async () => {
    const { organization, role, user } = await seedRoleAndMember('disabled', {
      disabled: true,
    });

    await expect(rolesService.deleteRole(organization.id, role.id)).rejects.toMatchObject({
      status: 409,
    });

    const membership = await prisma.userOrganization.findUnique({
      where: {
        userId_organizationId: { userId: user.id, organizationId: organization.id },
      },
      select: { roleId: true },
    });
    expect(membership?.roleId).toBe(role.id);
  });

  it('deletes a custom role that has no memberships', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organization = await prisma.organization.create({
      data: { name: `Role deletion unused ${suffix}` },
    });
    createdOrgIds.push(organization.id);
    const role = await prisma.appRole.create({
      data: {
        organizationId: organization.id,
        key: `unused-${suffix}`,
        name: 'Unused custom role',
        isSystem: false,
      },
    });
    createdRoleIds.push(role.id);

    await expect(rolesService.deleteRole(organization.id, role.id)).resolves.toEqual({
      id: role.id,
    });
    expect(
      await prisma.appRole.findUnique({ where: { id: role.id } })
    ).toBeNull();
  });
});
