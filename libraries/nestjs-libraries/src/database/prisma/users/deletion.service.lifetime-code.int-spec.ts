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

const LEGACY_RECEIPT_MIGRATION_SQL = readFileSync(
  path.join(
    __dirname,
    '../migrations/20261218130000_lifetime_code_legacy_receipt/migration.sql',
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

function splitSqlScript(sql: string): string[] {
  const text = sql.replace(/--.*$/gm, '');
  const statements: string[] = [];
  let start = 0;
  let dollarTag: string | undefined;
  for (let i = 0; i < text.length; i++) {
    if (dollarTag) {
      if (text.startsWith(dollarTag, i)) {
        i += dollarTag.length - 1;
        dollarTag = undefined;
      }
      continue;
    }
    if (text[i] === '$') {
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(text.slice(i))?.[0];
      if (tag) {
        dollarTag = tag;
        i += tag.length - 1;
        continue;
      }
    }
    if (text[i] === ';') {
      const statement = text.slice(start, i).trim();
      if (statement) statements.push(statement);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

async function applyLegacyReceiptMigration(prisma: PrismaClient) {
  for (const statement of splitSqlScript(LEGACY_RECEIPT_MIGRATION_SQL)) {
    await prisma.$executeRawUnsafe(statement);
  }
}

async function applyLegacyReceiptTrigger(prisma: PrismaClient) {
  const fn = LEGACY_RECEIPT_MIGRATION_SQL.match(
    /CREATE OR REPLACE FUNCTION[\s\S]*?\$\$;/,
  )?.[0];
  const trigger = LEGACY_RECEIPT_MIGRATION_SQL.match(
    /CREATE TRIGGER[\s\S]*?;/,
  )?.[0];
  if (!fn || !trigger) {
    throw new Error('legacy receipt migration must define its trigger');
  }
  await prisma.$executeRawUnsafe(
    'DROP TRIGGER IF EXISTS "UsedCodes_keep_receipt_before_delete" ON "UsedCodes"',
  );
  await prisma.$executeRawUnsafe(fn);
  await prisma.$executeRawUnsafe(trigger);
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
      queueOrganizationObjects: async () => ({ queued: 0 }),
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

      // The legacy-visible receipt is detached (orgId -> NULL) instead of
      // erased, so v1.7.0 replicas still see the code as used; the tombstone
      // has no org link at all.
      expect(
        await prisma.usedCodes.findFirst({ where: { code } }),
      ).toMatchObject({ code, orgId: null });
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

      expect(
        await prisma.usedCodes.findFirst({ where: { code } }),
      ).toMatchObject({ code, orgId: null });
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

  it('keeps a v1.7.0 replica from redeeming the code after a v2.0.0 org deletion', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { payments, deletion } = makeServices(prisma);
    const code = `mixed-redeem-${makeId(12)}`;
    const encrypted = AuthService.fixedEncryption(code);
    let firstOrgId: string | undefined;
    let secondOrgId: string | undefined;
    try {
      const first = await prisma.organization.create({
        data: { name: 'mixed-redeem-first' },
      });
      const second = await prisma.organization.create({
        data: { name: 'mixed-redeem-second' },
      });
      firstOrgId = first.id;
      secondOrgId = second.id;

      await expect(payments.lifetimeDeal(first.id, encrypted)).resolves.toEqual(
        { success: true },
      );
      await deletion.deleteOrganization(first.id);

      // v1.7.0's getCode checks only UsedCodes. The detached receipt is still
      // there, matching what the old query selects.
      const legacyVisible = await prisma.$queryRaw<Array<{ code: string }>>`
        SELECT "code" FROM "UsedCodes" WHERE "code" = ${code} LIMIT 1
      `;
      expect(legacyVisible).toEqual([{ code }]);

      // Even if the old replica skipped its pre-check, its transaction's
      // UsedCodes insert loses on the unique index and rolls back, exactly as
      // v1.7.0's isUsedCodeViolation catch handles it.
      let oldReplicaGranted = false;
      try {
        await prisma.$transaction(async (tx) => {
          await tx.usedCodes.create({ data: { code, orgId: second.id } });
          await tx.subscription.create({
            data: {
              organizationId: second.id,
              subscriptionTier: 'AGENCY',
              totalChannels: 10,
              isLifetime: true,
            },
          });
        });
        oldReplicaGranted = true;
      } catch (err) {
        expect(err).toMatchObject({ code: 'P2002' });
      }
      expect(oldReplicaGranted).toBe(false);
      expect(
        await prisma.subscription.count({
          where: { organizationId: second.id },
        }),
      ).toBe(0);

      await expect(
        payments.lifetimeDeal(second.id, encrypted),
      ).resolves.toEqual({ success: false });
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

  it('keeps a v1.7.0 explicit UsedCodes delete from removing the receipt before org deletion', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { payments, deletion } = makeServices(prisma);
    const code = `mixed-delete-${makeId(12)}`;
    const encrypted = AuthService.fixedEncryption(code);
    let firstOrgId: string | undefined;
    let secondOrgId: string | undefined;
    try {
      await applyLegacyReceiptTrigger(prisma);
      const first = await prisma.organization.create({
        data: { name: 'mixed-delete-first' },
      });
      const second = await prisma.organization.create({
        data: { name: 'mixed-delete-second' },
      });
      firstOrgId = first.id;
      secondOrgId = second.id;

      await expect(payments.lifetimeDeal(first.id, encrypted)).resolves.toEqual(
        { success: true },
      );

      // Mirror v1.7.0's teardown: explicit UsedCodes deleteMany, then delete the
      // organization. The trigger cancels the direct delete and the FK detaches
      // the receipt during the organization delete.
      const directDelete = await prisma.usedCodes.deleteMany({
        where: { orgId: first.id },
      });
      expect(directDelete.count).toBe(0);
      await prisma.organization.delete({ where: { id: first.id } });

      expect(
        await prisma.usedCodes.findFirst({ where: { code } }),
      ).toMatchObject({ code, orgId: null });
      await expect(
        payments.lifetimeDeal(second.id, encrypted),
      ).resolves.toEqual({ success: false });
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

  it('retains a legacy v1.7.0-written receipt when v2.0.0 deletes its organization', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { payments, deletion } = makeServices(prisma);
    const code = `legacy-write-${makeId(12)}`;
    const encrypted = AuthService.fixedEncryption(code);
    let firstOrgId: string | undefined;
    let secondOrgId: string | undefined;
    try {
      const first = await prisma.organization.create({
        data: { name: 'legacy-write-first' },
      });
      const second = await prisma.organization.create({
        data: { name: 'legacy-write-second' },
      });
      firstOrgId = first.id;
      secondOrgId = second.id;

      // v1.7.0 writes only UsedCodes (no RedeemedLifetimeCode tombstone).
      await prisma.usedCodes.create({ data: { code, orgId: first.id } });

      await deletion.deleteOrganization(first.id);

      expect(
        await prisma.usedCodes.findFirst({ where: { code } }),
      ).toMatchObject({ code, orgId: null });
      await expect(
        payments.lifetimeDeal(second.id, encrypted),
      ).resolves.toEqual({ success: false });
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
});

describe('UsedCodes legacy receipt migration (integration)', () => {
  it('detaches receipts on org deletion and blocks attached direct deletes', async () => {
    const { url, drop } = await createTestDatabase('-legacy-receipt');
    const prisma = getTestPrisma(url);
    try {
      // Recreate the pre-migration shape: orgId required with ON DELETE CASCADE
      // and no receipt-preservation trigger.
      await prisma.$executeRawUnsafe(
        'ALTER TABLE "UsedCodes" DROP CONSTRAINT "UsedCodes_orgId_fkey"',
      );
      await prisma.$executeRawUnsafe(
        'ALTER TABLE "UsedCodes" ALTER COLUMN "orgId" SET NOT NULL',
      );
      await prisma.$executeRawUnsafe(
        'ALTER TABLE "UsedCodes" ADD CONSTRAINT "UsedCodes_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE',
      );

      await applyLegacyReceiptMigration(prisma);

      const org = await prisma.organization.create({
        data: { name: 'legacy-receipt-migration' },
      });
      await prisma.usedCodes.create({
        data: { code: 'migrated-receipt', orgId: org.id },
      });

      const directDelete = await prisma.usedCodes.deleteMany({
        where: { orgId: org.id },
      });
      expect(directDelete.count).toBe(0);

      await prisma.organization.delete({ where: { id: org.id } });
      expect(
        await prisma.usedCodes.findFirst({
          where: { code: 'migrated-receipt' },
        }),
      ).toMatchObject({ code: 'migrated-receipt', orgId: null });

      // Detached rows can be cleaned up after old replicas are drained.
      const cleanup = await prisma.usedCodes.deleteMany({
        where: { code: 'migrated-receipt' },
      });
      expect(cleanup.count).toBe(1);
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 60_000);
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
