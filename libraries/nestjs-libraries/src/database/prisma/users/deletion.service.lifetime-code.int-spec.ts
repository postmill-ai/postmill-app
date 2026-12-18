import { describe, it, expect, inject } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import {
  createTestDatabase,
  getTestPrisma,
} from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { SubscriptionRepository } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.repository';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { PaymentsService } from '@postmill-ai/nestjs-libraries/payments/payments.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { DeletionService } from './deletion.service';

const MIGRATION_SQL = readFileSync(
  path.join(
    __dirname,
    '../migrations/20261211170000_redeemed_lifetime_code/migration.sql',
  ),
  'utf8',
);

async function applyMigration(prisma: PrismaClient) {
  // Strip `--` line comments first: they may contain semicolons.
  const statements = MIGRATION_SQL.replace(/--.*$/gm, '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const statement of statements) {
    await prisma.$executeRawUnsafe(statement);
  }
}

function makeServices(prisma: PrismaClient) {
  const asService = prisma as unknown as PrismaService;
  const repository = new SubscriptionRepository(
    new PrismaRepository<'subscription'>(asService),
    new PrismaRepository<'organization'>(asService),
    new PrismaRepository<'user'>(asService),
    new PrismaRepository<'credits'>(asService),
    new PrismaRepository<'usedCodes'>(asService),
    asService,
  );
  const subscription = new SubscriptionService(
    repository,
    {} as any,
    {} as any,
  );
  const payments = new PaymentsService(
    subscription,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const deletion = new DeletionService(
    asService,
    {
      create: async () => ({}),
      createInTransaction: async () => ({}),
    } as any,
    {
      queueOrganizationObjects: async () => ({
        queued: 0,
        unreachable: [] as string[],
      }),
      processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
    } as any
  );
  return { payments, deletion };
}

describe('Lifetime code tombstones (integration)', () => {
  it('keeps the code used after its organization is deleted', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { payments, deletion } = makeServices(prisma);
    const code = `tombstone-${makeId(12)}`;
    const encrypted = AuthService.fixedEncryption(code);
    let firstOrgId: string | undefined;
    let secondOrgId: string | undefined;
    try {
      const first = await prisma.organization.create({
        data: { name: 'tombstone-first' },
      });
      const second = await prisma.organization.create({
        data: { name: 'tombstone-second' },
      });
      firstOrgId = first.id;
      secondOrgId = second.id;

      await expect(payments.lifetimeDeal(first.id, encrypted)).resolves.toEqual(
        {
          success: true,
        },
      );
      expect(
        await prisma.usedCodes.findFirst({ where: { code } }),
      ).toMatchObject({ orgId: first.id });
      expect(
        await prisma.redeemedLifetimeCode.findUnique({ where: { code } }),
      ).not.toBeNull();

      await deletion.deleteOrganization(first.id);

      // The org-scoped receipt is erased; the tombstone has no org link.
      expect(await prisma.usedCodes.findFirst({ where: { code } })).toBeNull();
      const tombstone = await prisma.redeemedLifetimeCode.findUnique({
        where: { code },
      });
      expect(tombstone).not.toBeNull();
      await expect(
        payments.lifetimeDeal(second.id, encrypted),
      ).resolves.toEqual({
        success: false,
      });
      expect(
        await prisma.subscription.count({
          where: { organizationId: second.id },
        }),
      ).toBe(0);
    } finally {
      await prisma.subscription.deleteMany({
        where: {
          organizationId: {
            in: [firstOrgId, secondOrgId].filter(Boolean) as string[],
          },
        },
      });
      await prisma.organization.deleteMany({
        where: {
          id: { in: [firstOrgId, secondOrgId].filter(Boolean) as string[] },
        },
      });
      await prisma.usedCodes.deleteMany({ where: { code } });
      await prisma.redeemedLifetimeCode.deleteMany({ where: { code } });
      await prisma.$disconnect();
    }
  });

  it('keeps the code used when its owner user deletes their account', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { payments, deletion } = makeServices(prisma);
    const code = `tombstone-user-${makeId(12)}`;
    const encrypted = AuthService.fixedEncryption(code);
    let ownerId: string | undefined;
    let firstOrgId: string | undefined;
    let secondOrgId: string | undefined;
    try {
      const owner = await prisma.user.create({
        data: {
          email: `tombstone-${makeId(8)}@deletion.int`,
          providerName: 'LOCAL',
        },
      });
      const org = await prisma.organization.create({
        data: { name: 'tombstone-owned' },
      });
      const second = await prisma.organization.create({
        data: { name: 'tombstone-after-user' },
      });
      ownerId = owner.id;
      firstOrgId = org.id;
      secondOrgId = second.id;
      await prisma.userOrganization.create({
        data: { userId: owner.id, organizationId: org.id },
      });

      await expect(payments.lifetimeDeal(org.id, encrypted)).resolves.toEqual({
        success: true,
      });
      await deletion.deleteUser(owner.id);

      expect(await prisma.usedCodes.findFirst({ where: { code } })).toBeNull();
      expect(
        await prisma.redeemedLifetimeCode.findUnique({ where: { code } }),
      ).not.toBeNull();
      await expect(
        payments.lifetimeDeal(second.id, encrypted),
      ).resolves.toEqual({
        success: false,
      });
    } finally {
      await prisma.subscription.deleteMany({
        where: {
          organizationId: {
            in: [firstOrgId, secondOrgId].filter(Boolean) as string[],
          },
        },
      });
      await prisma.userOrganization.deleteMany({
        where: {
          organizationId: {
            in: [firstOrgId, secondOrgId].filter(Boolean) as string[],
          },
        },
      });
      await prisma.organization.deleteMany({
        where: {
          id: { in: [firstOrgId, secondOrgId].filter(Boolean) as string[] },
        },
      });
      await prisma.usedCodes.deleteMany({ where: { code } });
      await prisma.redeemedLifetimeCode.deleteMany({ where: { code } });
      if (ownerId) {
        await prisma.user.deleteMany({ where: { id: ownerId } });
      }
      await prisma.$disconnect();
    }
  });
});

describe('RedeemedLifetimeCode migration (integration)', () => {
  it('backfills existing UsedCodes rows as tombstones', async () => {
    const { url, drop } = await createTestDatabase('-redeemed-lifetime-code');
    const prisma = getTestPrisma(url);
    try {
      // The harness pushes the post-migration schema; recreate the pre-fix
      // shape so this exercises the committed migration itself.
      await prisma.$executeRawUnsafe('DROP TABLE "RedeemedLifetimeCode"');
      const org = await prisma.organization.create({
        data: { name: 'tombstone-migration' },
      });
      const redeemedAt = new Date('2026-01-01T00:00:00.000Z');
      await prisma.usedCodes.create({
        data: { code: 'kept', orgId: org.id, createdAt: redeemedAt },
      });

      await applyMigration(prisma);

      const tombstone = await prisma.redeemedLifetimeCode.findUnique({
        where: { code: 'kept' },
      });
      expect(tombstone).not.toBeNull();
      expect(tombstone!.createdAt).toEqual(redeemedAt);
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 60_000);
});
