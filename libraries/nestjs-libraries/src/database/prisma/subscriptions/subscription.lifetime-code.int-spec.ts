import { describe, it, expect } from 'vitest';
import { inject } from 'vitest';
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
import { SubscriptionRepository } from './subscription.repository';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';

function makeRepository(prisma: PrismaClient) {
  const asService = prisma as unknown as PrismaService;
  return new SubscriptionRepository(
    new PrismaRepository<'subscription'>(asService),
    new PrismaRepository<'organization'>(asService),
    new PrismaRepository<'user'>(asService),
    new PrismaRepository<'credits'>(asService),
    new PrismaRepository<'usedCodes'>(asService),
    asService
  );
}

const redeem = (
  repo: SubscriptionRepository,
  orgId: string,
  code: string
) =>
  repo.createOrUpdateSubscription(
    false,
    makeId(10),
    orgId,
    pricing.AGENCY.channel,
    'AGENCY',
    'MONTHLY',
    null,
    code,
    { id: orgId },
    'manual'
  );

const MIGRATION_SQL = readFileSync(
  path.join(
    __dirname,
    '../migrations/20261211120000_used_codes_unique_code/migration.sql'
  ),
  'utf8'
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

describe('Lifetime code redemption (integration)', () => {
  it('grants exactly one of two concurrent redemptions of the same code', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repo = makeRepository(prisma);
    try {
      const first = await prisma.organization.create({ data: { name: 'race-a' } });
      const second = await prisma.organization.create({ data: { name: 'race-b' } });
      const code = `race-${makeId(12)}`;

      const results = await Promise.all([
        redeem(repo, first.id, code),
        redeem(repo, second.id, code),
      ]);

      // The loser resolves false (code already used); it never throws, and its
      // subscription write rolled back with the failed reservation insert.
      expect(results.filter((result) => result === false)).toHaveLength(1);
      expect(results.filter((result) => result !== false)).toHaveLength(1);

      const used = await prisma.usedCodes.findMany({ where: { code } });
      expect(used).toHaveLength(1);
      expect([first.id, second.id]).toContain(used[0].orgId);

      const subscriptions = await prisma.subscription.findMany({
        where: { organizationId: { in: [first.id, second.id] } },
      });
      expect(subscriptions).toHaveLength(1);
      expect(subscriptions[0].organizationId).toBe(used[0].orgId);
      expect(subscriptions[0].isLifetime).toBe(true);
      expect(subscriptions[0].subscriptionTier).toBe('AGENCY');
    } finally {
      await prisma.$disconnect();
    }
  });

  it('rejects a second sequential redemption without touching the second org', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repo = makeRepository(prisma);
    try {
      const first = await prisma.organization.create({ data: { name: 'seq-a' } });
      const second = await prisma.organization.create({ data: { name: 'seq-b' } });
      const code = `seq-${makeId(12)}`;

      expect(await redeem(repo, first.id, code)).not.toBe(false);
      expect(await redeem(repo, second.id, code)).toBe(false);

      expect(await prisma.usedCodes.count({ where: { code } })).toBe(1);
      expect(
        await prisma.subscription.count({
          where: { organizationId: { in: [first.id, second.id] } },
        })
      ).toBe(1);
    } finally {
      await prisma.$disconnect();
    }
  });
});

describe('UsedCodes unique-code migration (integration)', () => {
  it('applies cleanly when there are no duplicate codes', async () => {
    const { url, drop } = await createTestDatabase('-lifetime-empty');
    const prisma = getTestPrisma(url);
    try {
      // The harness pushes the post-migration schema; recreate the pre-fix
      // shape so this exercises the committed migration itself.
      await prisma.$executeRawUnsafe('DROP INDEX "UsedCodes_code_key"');
      await prisma.$executeRawUnsafe(
        'CREATE INDEX "UsedCodes_code_idx" ON "UsedCodes"("code")'
      );
      const org = await prisma.organization.create({ data: { name: 'mig-empty' } });
      await prisma.usedCodes.create({ data: { code: 'once', orgId: org.id } });

      await applyMigration(prisma);

      await expect(
        prisma.usedCodes.create({ data: { code: 'once', orgId: org.id } })
      ).rejects.toMatchObject({ code: 'P2002' });
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 60_000);

  it('keeps the earliest row and removes legacy duplicates before creating the index', async () => {
    const { url, drop } = await createTestDatabase('-lifetime-dupes');
    const prisma = getTestPrisma(url);
    try {
      await prisma.$executeRawUnsafe('DROP INDEX "UsedCodes_code_key"');
      await prisma.$executeRawUnsafe(
        'CREATE INDEX "UsedCodes_code_idx" ON "UsedCodes"("code")'
      );
      const earliest = await prisma.organization.create({ data: { name: 'mig-early' } });
      const later = await prisma.organization.create({ data: { name: 'mig-late' } });
      await prisma.usedCodes.create({
        data: {
          code: 'legacy',
          orgId: earliest.id,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      await prisma.usedCodes.create({
        data: {
          code: 'legacy',
          orgId: later.id,
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      });

      await applyMigration(prisma);

      const rows = await prisma.usedCodes.findMany({ where: { code: 'legacy' } });
      expect(rows).toHaveLength(1);
      expect(rows[0].orgId).toBe(earliest.id);
      await expect(
        prisma.usedCodes.create({ data: { code: 'legacy', orgId: later.id } })
      ).rejects.toMatchObject({ code: 'P2002' });
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 60_000);
});
