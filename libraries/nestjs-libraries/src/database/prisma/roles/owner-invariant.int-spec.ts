import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { OrganizationRepository } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.repository';
import { DeletionService } from '@postmill-ai/nestjs-libraries/database/prisma/users/deletion.service';
import { RolesRepository } from './roles.repository';

// Regression coverage for KAN-1032. Every owner-destructive path must serialize
// its last-owner check with the membership write; a standalone count followed by
// a separate update/delete lets two requests each observe two owners and then
// remove both.
describe('owner invariant under concurrent membership mutations (integration)', () => {
  const prisma = getTestPrisma(inject('dbUrl'));
  const prismaService = prisma as unknown as PrismaService;
  const organizationRepository = new OrganizationRepository(
    new PrismaRepository<'organization'>(prismaService),
    new PrismaRepository<'userOrganization'>(prismaService),
    new PrismaRepository<'user'>(prismaService),
    new PrismaRepository<'storageProviderConfig'>(prismaService),
    new PrismaRepository<'appRole'>(prismaService),
    new PrismaTransaction(prismaService)
  );
  const rolesRepository = new RolesRepository(
    new PrismaRepository<'appRole'>(prismaService),
    new PrismaRepository<'permission'>(prismaService),
    new PrismaRepository<'appRolePermission'>(prismaService),
    new PrismaRepository<'userOrganization'>(prismaService),
    new PrismaTransaction(prismaService)
  );
  const deletionService = new DeletionService(prismaService, {
    create: async () => ({}),
  } as any);

  let ownerRoleId: string;
  let adminRoleId: string;
  const createdOrgIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdRoleIds: string[] = [];

  const role = async (key: 'owner' | 'admin' | 'member') => {
    const existing = await prisma.appRole.findFirst({
      where: { organizationId: null, key, isSystem: true },
    });
    if (existing) return existing.id;
    const created = await prisma.appRole.create({
      data: { key, name: key, isSystem: true },
    });
    createdRoleIds.push(created.id);
    return created.id;
  };

  const seedTwoOwners = async (label: string) => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}-${label}`;
    const organization = await prisma.organization.create({
      data: { name: `Owner invariant ${suffix}` },
    });
    createdOrgIds.push(organization.id);

    const users = await Promise.all(
      [0, 1].map(async (index) => {
        const user = await prisma.user.create({
          data: {
            email: `owner-invariant-${index}-${suffix}@example.test`,
            providerName: 'LOCAL',
            activated: true,
          },
        });
        createdUserIds.push(user.id);
        return user;
      })
    );

    await prisma.userOrganization.createMany({
      data: users.map((user) => ({
        userId: user.id,
        organizationId: organization.id,
        roleId: ownerRoleId,
      })),
    });

    return { organization, users };
  };

  const enabledOwners = (organizationId: string) =>
    prisma.userOrganization.count({
      where: {
        organizationId,
        roleId: ownerRoleId,
        disabled: false,
      },
    });

  const expectOneMutationRejected = (
    results: PromiseSettledResult<unknown>[]
  ) => {
    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect(rejected?.reason).toMatchObject({
      message: 'Cannot remove the last owner',
      status: 403,
    });
  };

  beforeAll(async () => {
    ownerRoleId = await role('owner');
    adminRoleId = await role('admin');
  });

  afterEach(async () => {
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
  });

  afterAll(async () => {
    if (createdRoleIds.length) {
      await prisma.appRole.deleteMany({
        where: { id: { in: createdRoleIds } },
      });
    }
    await prisma.$disconnect();
  });

  it('keeps one enabled owner when two owners are demoted through the primary role API', async () => {
    const { organization, users } = await seedTwoOwners('primary');

    const results = await Promise.allSettled([
      rolesRepository.assignRoleToMember(organization.id, users[0].id, adminRoleId),
      rolesRepository.assignRoleToMember(organization.id, users[1].id, adminRoleId),
    ]);

    expectOneMutationRejected(results);
    expect(await enabledOwners(organization.id)).toBe(1);
  });

  it('keeps one enabled owner when two owners are demoted through the legacy role route', async () => {
    const { organization, users } = await seedTwoOwners('legacy');

    const results = await Promise.allSettled([
      organizationRepository.changeTeamMemberRole(
        organization.id,
        users[0].id,
        'USER',
        adminRoleId
      ),
      organizationRepository.changeTeamMemberRole(
        organization.id,
        users[1].id,
        'USER',
        adminRoleId
      ),
    ]);

    expectOneMutationRejected(results);
    expect(await enabledOwners(organization.id)).toBe(1);
  });

  it('keeps one enabled owner when two owners remove each other', async () => {
    const { organization, users } = await seedTwoOwners('removal');

    const results = await Promise.allSettled([
      organizationRepository.deleteTeamMember(organization.id, users[0].id),
      organizationRepository.deleteTeamMember(organization.id, users[1].id),
    ]);

    expectOneMutationRejected(results);
    expect(await enabledOwners(organization.id)).toBe(1);
  });

  it('shares the owner lock across the primary and removal paths', async () => {
    const { organization, users } = await seedTwoOwners('mixed');

    const results = await Promise.allSettled([
      rolesRepository.assignRoleToMember(organization.id, users[0].id, adminRoleId),
      organizationRepository.deleteTeamMember(organization.id, users[1].id),
    ]);

    expectOneMutationRejected(results);
    expect(await enabledOwners(organization.id)).toBe(1);
  });

  it('keeps one enabled owner when account self-deletion races a demotion of the other owner', async () => {
    const { organization, users } = await seedTwoOwners('self-delete');

    const results = await Promise.allSettled([
      deletionService.deleteUser(users[0].id),
      rolesRepository.assignRoleToMember(organization.id, users[1].id, adminRoleId),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect([403, 409]).toContain(rejected?.reason?.status);
    expect(rejected?.reason?.message).toMatch(/last owner/i);
    expect(await enabledOwners(organization.id)).toBe(1);
  });
});
