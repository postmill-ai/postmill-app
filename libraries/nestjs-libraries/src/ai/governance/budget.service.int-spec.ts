import { inject } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { BudgetService } from './budget.service';

/**
 * Real-Postgres concurrency coverage for KAN-1160. Two independent Prisma
 * clients model two application instances racing the same organization and
 * provider gates; admission must serialize on the database, not process memory.
 */
describe('BudgetService admission concurrency (integration)', () => {
  let prismaA: PrismaClient;
  let prismaB: PrismaClient;

  function serviceFor(prisma: PrismaClient) {
    const settingsManager = {
      getSettings: async () => ({ budgetSettings: {} }),
    };
    const aiSettings = {
      getOrgBudget: async (organizationId: string) => {
        const row = await prisma.organization.findUnique({
          where: { id: organizationId },
          select: {
            aiBudgetMonthlyCap: true,
            aiBudgetDailyCap: true,
            aiBudgetAlertThresholdPct: true,
          },
        });
        return row
          ? {
              monthlyCap: row.aiBudgetMonthlyCap ?? undefined,
              dailyCap: row.aiBudgetDailyCap ?? undefined,
              alertThresholdPct: row.aiBudgetAlertThresholdPct ?? undefined,
            }
          : null;
      },
      createSpendLog: (data: any) => prisma.aISpendLog.create({ data }),
    };

    return new BudgetService(
      settingsManager as any,
      aiSettings as any,
      new PrismaRepository<'aIOrgProviderConfig'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaRepository<'aISpendLog'>(prisma as unknown as PrismaService),
      { notifyBudgetThreshold: async () => undefined } as any,
      new PrismaRepository<'aIBudgetReservation'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
  }

  async function cleanup(organizationId: string) {
    await prismaA.aIBudgetReservation
      .deleteMany({ where: { organizationId } })
      .catch(() => undefined);
    await prismaA.aISpendLog
      .deleteMany({ where: { organizationId } })
      .catch(() => undefined);
    await prismaA.aIOrgProviderConfig
      .deleteMany({ where: { organizationId } })
      .catch(() => undefined);
    await prismaA.organization
      .delete({ where: { id: organizationId } })
      .catch(() => undefined);
  }

  beforeEach(() => {
    const url = inject('dbUrl');
    prismaA = getTestPrisma(url);
    prismaB = getTestPrisma(url);
  });

  afterEach(async () => {
    await prismaA.$disconnect();
    await prismaB.$disconnect();
  });

  it('admits only one of two concurrent calls against the org ceiling', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `budget-org-${suffix}`;
    try {
      await prismaA.organization.create({
        data: {
          id: organizationId,
          name: 'Budget concurrency org',
          aiBudgetMonthlyCap: 10,
        },
      });
      await prismaA.aISpendLog.create({
        data: {
          organizationId,
          provider: 'openai',
          model: 'gpt-4.1',
          scope: 'utility',
          inputTokens: 1,
          outputTokens: 0,
          costUsd: 9,
        },
      });

      const first = serviceFor(prismaA);
      const second = serviceFor(prismaB);
      const results = await Promise.all([
        first.checkBudget('utility', organizationId, 'openai'),
        second.checkBudget('utility', organizationId, 'openai'),
      ]);

      expect(results.filter((r) => r.allowed)).toHaveLength(1);
      expect(
        results.filter((r) => !r.allowed).map((r) => r.reason),
      ).toEqual(['org_budget_exceeded']);
      expect(
        await prismaA.aIBudgetReservation.count({
          where: { organizationId },
        }),
      ).toBe(1);
    } finally {
      await cleanup(organizationId);
    }
  });

  it('admits only one of two concurrent calls against the provider cap', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `budget-provider-org-${suffix}`;
    try {
      await prismaA.organization.create({
        data: { id: organizationId, name: 'Budget provider org' },
      });
      await prismaA.aIOrgProviderConfig.create({
        data: {
          organizationId,
          identifier: 'openai',
          version: 'v1',
          enabled: true,
          isActive: true,
          budgetMonthlyCap: 10,
        },
      });
      await prismaA.aISpendLog.create({
        data: {
          organizationId,
          provider: 'openai',
          model: 'gpt-4.1',
          scope: 'utility',
          inputTokens: 1,
          outputTokens: 0,
          costUsd: 9,
        },
      });

      const first = serviceFor(prismaA);
      const second = serviceFor(prismaB);
      const results = await Promise.all([
        first.checkBudget('utility', organizationId, 'openai'),
        second.checkBudget('utility', organizationId, 'openai'),
      ]);

      expect(results.filter((r) => r.allowed)).toHaveLength(1);
      expect(results.filter((r) => !r.allowed)).toEqual([
        expect.objectContaining({
          reason: 'provider_budget_exceeded',
          provider: 'openai',
        }),
      ]);
      expect(
        await prismaA.aIBudgetReservation.count({
          where: { organizationId, provider: 'openai' },
        }),
      ).toBe(1);
    } finally {
      await cleanup(organizationId);
    }
  });

  it('settling the admitted call frees its lease without double-counting', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `budget-settle-org-${suffix}`;
    try {
      await prismaA.organization.create({
        data: {
          id: organizationId,
          name: 'Budget settlement org',
          aiBudgetMonthlyCap: 10,
        },
      });

      const service = serviceFor(prismaA);
      const admitted = await service.checkBudget('utility', organizationId);
      expect(admitted.allowed).toBe(true);
      expect(admitted.reservationId).toBeTruthy();

      await service.recordSpend({
        organizationId,
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0.25,
        reservationId: admitted.reservationId,
      });

      expect(
        await prismaA.aIBudgetReservation.count({
          where: { organizationId },
        }),
      ).toBe(0);
      expect(
        await prismaA.aISpendLog.count({ where: { organizationId } }),
      ).toBe(1);

      const next = await service.checkBudget('utility', organizationId);
      expect(next.allowed).toBe(true);
    } finally {
      await cleanup(organizationId);
    }
  });
});
