import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OPERATION_COST_USD } from '@postmill-ai/nestjs-libraries/media/media-operation-cost';

const mockGroupBy = vi.fn().mockResolvedValue([]);
const mockCreateSpendLog = vi.fn().mockResolvedValue(undefined);
const mockFindUniqueSpendLog = vi.fn().mockResolvedValue(null);
const mockGetSettings = vi.fn().mockResolvedValue(null);
const mockGetOrgBudget = vi.fn().mockResolvedValue(null);

const mockRedis = vi.hoisted(() => {
  const data = new Map<string, string>();
  return {
    data,
    set: vi.fn(
      async (key: string, value: string, ...args: (string | number)[]) => {
        if (args.includes('NX') && data.has(key)) return null;
        data.set(key, value);
        return 'OK';
      },
    ),
  };
});

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: mockRedis,
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-settings.manager', () => ({
  AiSettingsManager: class MockManager {
    getSettings = mockGetSettings;
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service', () => ({
  AiSettingsService: class MockAiSettings {
    createSpendLog = mockCreateSpendLog;
    getOrgBudget = mockGetOrgBudget;
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service', () => ({
  NotificationService: class MockNotifications {
    notifyBudgetThreshold = vi.fn().mockResolvedValue(undefined);
  },
}));

const mockComputeCost = vi.fn().mockReturnValue(0.123);
vi.mock('@reaatech/agent-budget-pricing', () => ({
  PricingEngine: class MockPricing {
    computeCost = mockComputeCost;
  },
}));

import { BudgetService } from './budget.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';

const mockFindFirstProviderConfig = vi.fn().mockResolvedValue(null);
const mockOrgProviderRepo = {
  model: {
    aIOrgProviderConfig: { findFirst: mockFindFirstProviderConfig },
  },
};
const mockSpendLogRepo = { model: { aISpendLog: { groupBy: mockGroupBy } } };
const mockNotificationService = { notifyBudgetThreshold: vi.fn().mockResolvedValue(undefined) };
const mockReservationGroupBy = vi.fn().mockResolvedValue([]);
const mockReservationCreate = vi.fn().mockResolvedValue({ id: 'reservation-1' });
const mockReservationDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
const mockReservationFindFirst = vi.fn().mockResolvedValue(null);
const mockAdvisoryLock = vi.fn().mockResolvedValue(undefined);
const mockTx = {
  $executeRaw: mockAdvisoryLock,
  aISpendLog: {
    groupBy: mockGroupBy,
    create: mockCreateSpendLog,
    findUnique: mockFindUniqueSpendLog,
  },
  aIBudgetReservation: {
    groupBy: mockReservationGroupBy,
    create: mockReservationCreate,
    deleteMany: mockReservationDeleteMany,
    findFirst: mockReservationFindFirst,
  },
};
const mockTransaction = {
  model: {
    $transaction: vi.fn(async (callback: any) => callback(mockTx)),
  },
};
const mockReservationRepo = {
  model: { aIBudgetReservation: { deleteMany: mockReservationDeleteMany } },
};

describe('BudgetService', () => {
  let service: BudgetService;

  function freshService() {
    return new BudgetService(
      new (AiSettingsManager as any)(),
      new (AiSettingsService as any)(),
      mockOrgProviderRepo as any,
      mockSpendLogRepo as any,
      mockNotificationService as any,
      mockReservationRepo as any,
      mockTransaction as any,
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateSpendLog.mockReset().mockResolvedValue(undefined);
    mockFindUniqueSpendLog.mockReset().mockResolvedValue(null);
    mockRedis.data.clear();
    mockRedis.set.mockClear();
    process.env.REDIS_URL = 'redis://localhost:6379';
    mockGroupBy.mockReset().mockResolvedValue([]);
    mockReservationGroupBy.mockReset().mockResolvedValue([]);
    mockReservationCreate.mockReset().mockResolvedValue({ id: 'reservation-1' });
    mockReservationDeleteMany.mockReset().mockResolvedValue({ count: 0 });
    mockReservationFindFirst.mockReset().mockResolvedValue(null);
    mockFindFirstProviderConfig.mockReset().mockResolvedValue(null);
    mockGetSettings.mockReset().mockResolvedValue(null);
    mockGetOrgBudget.mockReset().mockResolvedValue(null);
    service = freshService();
  });

  describe('checkBudget', () => {
    it('returns allowed:true when no caps are configured', async () => {
      mockGetSettings.mockResolvedValue({
        fallbackProvider: 'openai',
      });
      service = freshService();
      const result = await service.checkBudget('utility', 'org-1');
      expect(result.allowed).toBe(true);
    });

    it('returns allowed:true when budgetSettings is empty', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: {},
      });
      service = freshService();
      const result = await service.checkBudget('utility', 'org-1');
      expect(result.allowed).toBe(true);
    });

    it('returns allowed:true even when a global monthly cap is configured', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100 },
      });
      service = freshService();
      const result = await service.checkBudget('utility', 'org-1');
      expect(result.allowed).toBe(true);
    });

    it('returns allowed:true even when spend is over the global monthly cap', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100 },
      });
      mockGroupBy
        .mockResolvedValueOnce([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 150 } },
        ])
        .mockResolvedValueOnce([]);

      service = freshService();
      const result = await service.checkBudget('utility', 'org-1');
      expect(result.allowed).toBe(true);
    });

    it('returns allowed:true when no organizationId is provided', async () => {
      mockGetOrgBudget.mockResolvedValue({ monthlyCap: 1, dailyCap: null, alertThresholdPct: null });
      service = freshService();
      const result = await service.checkBudget('utility');
      expect(result.allowed).toBe(true);
      expect(mockGetOrgBudget).not.toHaveBeenCalled();
    });

    // ── Org-wide ceiling (Organization.aiBudget*) ──
    const orgRow = (monthlyCap: number | null, dailyCap: number | null = null) => ({
      monthlyCap,
      dailyCap,
      alertThresholdPct: null,
    });
    const ledger = (monthly: number, daily: number) =>
      mockGroupBy
        .mockResolvedValueOnce([{ organizationId: 'org-1', _sum: { costUsd: monthly } }])
        .mockResolvedValueOnce([{ organizationId: 'org-1', _sum: { costUsd: daily } }]);

    it('refuses with org_budget_exceeded when the org monthly ceiling is hit — even with no provider', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(10));
      ledger(10, 1);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1');

      expect(result).toEqual({ allowed: false, reason: 'org_budget_exceeded' });
      expect(mockFindFirstProviderConfig).not.toHaveBeenCalled();
    });

    it('refuses with org_budget_exceeded when the org daily ceiling is hit', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(null, 2));
      ledger(1, 2);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1', 'openai');

      expect(result).toEqual({ allowed: false, reason: 'org_budget_exceeded' });
    });

    it('applies the reservation buffer to the org ceiling', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(10));
      ledger(9.9995, 0);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1');

      expect(result.allowed).toBe(false);
    });

    it('falls through to the provider gate when the org is under its ceiling', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(100));
      mockFindFirstProviderConfig.mockResolvedValue({
        budgetMonthlyCap: 5,
        budgetDailyCap: null,
        budgetAlertThresholdPct: null,
      });
      // org spend (month, day), then provider spend (month, day)
      mockGroupBy
        .mockResolvedValueOnce([{ organizationId: 'org-1', _sum: { costUsd: 20 } }])
        .mockResolvedValueOnce([{ organizationId: 'org-1', _sum: { costUsd: 1 } }])
        .mockResolvedValueOnce([{ organizationId: 'org-1', provider: 'openai', _sum: { costUsd: 5 } }])
        .mockResolvedValueOnce([]);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1', 'openai');

      expect(result).toEqual({ allowed: false, reason: 'provider_budget_exceeded', provider: 'openai' });
    });

    it('prefers the org reason when both the org ceiling and the provider cap are exhausted', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(10));
      mockFindFirstProviderConfig.mockResolvedValue({ budgetMonthlyCap: 5, budgetDailyCap: null, budgetAlertThresholdPct: null });
      ledger(10, 0);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1', 'openai');

      expect(result.reason).toBe('org_budget_exceeded');
    });

    it('allows when the org has no ceiling and no provider is given', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(null, null));
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1');

      expect(result.allowed).toBe(true);
      expect(mockGroupBy).not.toHaveBeenCalled();
    });

    it('caches the org ceiling for a minute and re-reads after invalidateOrgCaps', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(null, null));
      service = freshService();

      await service.checkBudget('utility', 'org-1');
      await service.checkBudget('utility', 'org-1');
      expect(mockGetOrgBudget).toHaveBeenCalledTimes(1);

      service.invalidateOrgCaps('org-1');
      await service.checkBudget('utility', 'org-1');
      expect(mockGetOrgBudget).toHaveBeenCalledTimes(2);
    });

    it('invalidateProviderCaps forces the provider cap to be re-read', async () => {
      mockFindFirstProviderConfig.mockResolvedValue(null);
      service = freshService();

      await service.checkBudget('utility', 'org-1', 'openai');
      await service.checkBudget('utility', 'org-1', 'openai');
      expect(mockFindFirstProviderConfig).toHaveBeenCalledTimes(1);

      service.invalidateProviderCaps('org-1', 'openai');
      await service.checkBudget('utility', 'org-1', 'openai');
      expect(mockFindFirstProviderConfig).toHaveBeenCalledTimes(2);
    });

    it('returns allowed:true when provider cap is null', async () => {
      mockFindFirstProviderConfig.mockResolvedValue({
        identifier: 'openai',
        budgetMonthlyCap: null,
        budgetDailyCap: null,
        budgetAlertThresholdPct: null,
      });

      const result = await service.checkBudget('utility', 'org-1', 'openai');
      expect(result.allowed).toBe(true);
    });

    it('returns allowed:false when provider monthly cap is exhausted', async () => {
      mockFindFirstProviderConfig.mockResolvedValue({
        identifier: 'openai',
        budgetMonthlyCap: 10,
        budgetDailyCap: null,
        budgetAlertThresholdPct: null,
      });
      mockGroupBy
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'openai', _sum: { costUsd: 10 } },
        ])
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'openai', _sum: { costUsd: 1 } },
        ]);

      const result = await service.checkBudget('utility', 'org-1', 'openai');
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('provider_budget_exceeded');
      expect(result.provider).toBe('openai');
    });

    it('returns allowed:false when provider daily cap is exhausted', async () => {
      mockFindFirstProviderConfig.mockResolvedValue({
        identifier: 'openai',
        budgetMonthlyCap: null,
        budgetDailyCap: 5,
        budgetAlertThresholdPct: null,
      });
      mockGroupBy
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'openai', _sum: { costUsd: 1 } },
        ])
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'openai', _sum: { costUsd: 5 } },
        ]);

      const result = await service.checkBudget('utility', 'org-1', 'openai');
      expect(result.allowed).toBe(false);
      expect(result.provider).toBe('openai');
    });

    it('does not block a different provider when one provider cap is exhausted', async () => {
      mockFindFirstProviderConfig.mockImplementation((args: any) => {
        const caps =
          args.where.identifier === 'openai'
            ? { budgetMonthlyCap: 10, budgetDailyCap: null }
            : { budgetMonthlyCap: null, budgetDailyCap: null };
        return Promise.resolve({ identifier: args.where.identifier, ...caps });
      });
      mockGroupBy
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'openai', _sum: { costUsd: 10 } },
        ])
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'openai', _sum: { costUsd: 1 } },
        ]);

      const openai = await service.checkBudget('utility', 'org-1', 'openai');
      expect(openai.allowed).toBe(false);

      // The cache keyed by org+provider must not bleed across providers.
      const anthropic = await service.checkBudget('utility', 'org-1', 'anthropic');
      expect(anthropic.allowed).toBe(true);
    });

    // ── Atomic admission (in-flight leases) ──
    it('creates an in-flight reservation against the org ceiling', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(10));
      ledger(4, 1);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1', 'openai');

      expect(result).toEqual({ allowed: true, reservationId: 'reservation-1' });
      expect(mockTransaction.model.$transaction).toHaveBeenCalledTimes(1);
      expect(mockReservationCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: 'org-1',
          provider: 'openai',
          scope: 'utility',
          amountUsd: 1,
        }),
      });
      expect(mockAdvisoryLock).toHaveBeenCalled();
      // Namespaced so seat admission (KAN-1035) and AI budget admission for the
      // same organization never serialize on the same advisory lock.
      expect(mockAdvisoryLock.mock.calls[0]).toContain('org-1:ai_budget');
    });

    it('counts another caller’s in-flight reservation as spent headroom', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(10));
      ledger(9, 0);
      mockReservationGroupBy.mockResolvedValueOnce([
        { provider: null, _sum: { amountUsd: 1 } },
      ]);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1', 'openai');

      expect(result).toEqual({ allowed: false, reason: 'org_budget_exceeded' });
      expect(mockReservationCreate).not.toHaveBeenCalled();
    });

    it('counts in-flight reservations against the provider cap too', async () => {
      mockFindFirstProviderConfig.mockResolvedValue({
        budgetMonthlyCap: 10,
        budgetDailyCap: null,
        budgetAlertThresholdPct: null,
      });
      mockGroupBy
        .mockResolvedValueOnce([{ organizationId: 'org-1', provider: 'openai', _sum: { costUsd: 9 } }])
        .mockResolvedValueOnce([]);
      mockReservationGroupBy.mockResolvedValueOnce([
        { provider: 'openai', _sum: { amountUsd: 1 } },
      ]);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1', 'openai');

      expect(result).toEqual({
        allowed: false,
        reason: 'provider_budget_exceeded',
        provider: 'openai',
      });
      expect(mockReservationCreate).not.toHaveBeenCalled();
    });

    it('does not create a lease for a checkOnly pre-flight gate', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(10));
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1', undefined, {
        checkOnly: true,
      });

      expect(result).toEqual({ allowed: true });
      expect(mockTransaction.model.$transaction).not.toHaveBeenCalled();
      expect(mockReservationCreate).not.toHaveBeenCalled();
    });

    it('honors a caller-supplied reservation estimate', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(10));
      ledger(4, 0);
      service = freshService();

      await service.checkBudget('utility', 'org-1', undefined, {
        reservationUsd: 2.5,
      });

      expect(mockReservationCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ amountUsd: 2.5 }),
      });
    });

    it('admits parallel media calls when their operation-cost leases fit under the cap', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(0.1));
      mockGroupBy.mockResolvedValue([
        { organizationId: 'org-1', _sum: { costUsd: 0 } },
      ]);
      const reservations = new Map<string, number>();
      let sequence = 0;
      mockReservationGroupBy.mockImplementation(async (args: any) => {
        const total = [...reservations.values()].reduce((sum, value) => sum + value, 0);
        return total > 0
          ? [{ provider: args?.where?.provider, _sum: { amountUsd: total } }]
          : [];
      });
      mockReservationCreate.mockImplementation(async (args: any) => {
        const id = `reservation-${++sequence}`;
        reservations.set(id, args.data.amountUsd);
        return { id };
      });
      let tail: Promise<void> = Promise.resolve();
      const transactionMock = mockTransaction.model.$transaction as any;
      const originalImpl = transactionMock.getMockImplementation();
      transactionMock.mockImplementation(async (callback: any) => {
        const previous = tail;
        let release!: () => void;
        tail = new Promise<void>((resolve) => {
          release = resolve;
        });
        await previous;
        try {
          return await callback(mockTx);
        } finally {
          release();
        }
      });
      service = freshService();

      try {
        const results = await Promise.all(
          Array.from({ length: 2 }, () =>
            service.checkBudget('media', 'org-1', 'fal', {
              reservationUsd: OPERATION_COST_USD.image,
            }),
          ),
        );

        expect(results.every((result) => result.allowed)).toBe(true);
        expect([...reservations.values()].reduce((sum, value) => sum + value, 0)).toBeCloseTo(
          OPERATION_COST_USD.image * 2,
        );
      } finally {
        transactionMock.mockImplementation(originalImpl);
      }
    });

    it('does not admit every parallel call when model-priced leases exceed the headroom (KAN-2820)', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(0.05));
      mockGroupBy.mockResolvedValue([{ organizationId: 'org-1', _sum: { costUsd: 0 } }]);
      mockComputeCost.mockReturnValue(0.075);
      const reservations = new Map<string, number>();
      let sequence = 0;
      mockReservationGroupBy.mockImplementation(async () => {
        const total = [...reservations.values()].reduce((sum, value) => sum + value, 0);
        return total > 0 ? [{ _sum: { amountUsd: total } }] : [];
      });
      mockReservationCreate.mockImplementation(async (args: any) => {
        const id = `reservation-${++sequence}`;
        reservations.set(id, args.data.amountUsd);
        return { id };
      });
      let tail: Promise<void> = Promise.resolve();
      const transactionMock = mockTransaction.model.$transaction as any;
      const originalImpl = transactionMock.getMockImplementation();
      transactionMock.mockImplementation(async (callback: any) => {
        const previous = tail;
        let release!: () => void;
        tail = new Promise<void>((resolve) => {
          release = resolve;
        });
        await previous;
        try {
          return await callback(mockTx);
        } finally {
          release();
        }
      });
      service = freshService();

      try {
        const lease = await service.estimateCost({
          provider: 'anthropic',
          model: 'claude-opus-4-1',
          inputTokens: 10,
          outputTokens: 1000,
        });
        expect(lease).toBeCloseTo(0.075);

        const results = await Promise.all(
          Array.from({ length: 20 }, () =>
            service.checkBudget('utility', 'org-1', 'anthropic', { reservationUsd: lease! }),
          ),
        );

        const admitted = results.filter((result) => result.allowed);
        expect(admitted).toHaveLength(1);
        expect(results.filter((result) => !result.allowed).every(
          (result) => result.reason === 'org_budget_exceeded',
        )).toBe(true);
      } finally {
        transactionMock.mockImplementation(originalImpl);
        mockComputeCost.mockReturnValue(0.123);
      }
    });

    it('admits a call under a cap smaller than the default lease and leases only the headroom', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(null, 0.5));
      ledger(0, 0);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1');

      expect(result).toEqual({ allowed: true, reservationId: 'reservation-1' });
      expect(mockReservationCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ amountUsd: 0.5 }),
      });
    });

    it('rejects the next caller once a clamped lease has taken the remaining headroom', async () => {
      mockGetOrgBudget.mockResolvedValue(orgRow(10));
      ledger(9.2, 9.2);
      mockReservationGroupBy.mockResolvedValueOnce([
        { provider: null, _sum: { amountUsd: 0.8 } },
      ]);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1');

      expect(result).toEqual({ allowed: false, reason: 'org_budget_exceeded' });
      expect(mockReservationCreate).not.toHaveBeenCalled();
    });

    // Regression (KAN-1229): the cap lookup used to require isActive=true, so a
    // provider selected as a category default or fallback while not being the
    // org's primary found no caps row and bypassed its configured cap.
    const nonActiveRow = (caps: {
      budgetMonthlyCap?: number | null;
      budgetDailyCap?: number | null;
    }) =>
      mockFindFirstProviderConfig.mockImplementation((args: any) =>
        Promise.resolve(
          args.where.isActive
            ? null
            : {
                identifier: 'anthropic',
                budgetMonthlyCap: caps.budgetMonthlyCap ?? null,
                budgetDailyCap: caps.budgetDailyCap ?? null,
                budgetAlertThresholdPct: null,
              },
        ),
      );

    it('enforces a non-active provider monthly cap (category default / fallback)', async () => {
      nonActiveRow({ budgetMonthlyCap: 1 });
      mockGroupBy
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'anthropic', _sum: { costUsd: 1 } },
        ])
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'anthropic', _sum: { costUsd: 1 } },
        ]);
      service = freshService();

      const result = await service.checkBudget('generator', 'org-1', 'anthropic');

      expect(result).toEqual({
        allowed: false,
        reason: 'provider_budget_exceeded',
        provider: 'anthropic',
      });
      const where = mockFindFirstProviderConfig.mock.calls[0][0].where;
      expect(where.isActive).toBeUndefined();
    });

    it('enforces a non-active provider daily cap (category default / fallback)', async () => {
      nonActiveRow({ budgetDailyCap: 1 });
      mockGroupBy
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'anthropic', _sum: { costUsd: 1 } },
        ])
        .mockResolvedValueOnce([
          { organizationId: 'org-1', provider: 'anthropic', _sum: { costUsd: 1 } },
        ]);
      service = freshService();

      const result = await service.checkBudget('generator', 'org-1', 'anthropic');

      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('provider_budget_exceeded');
    });
  });

  // ── UTC day/month windows (KAN-1424) ──
  // Enforcement and alert windows must match the Usage tab, which reports UTC
  // windows. A self-hoster on a non-UTC server used to see enforcement restart
  // at the server-local midnight, ignoring spend from earlier in the UTC day.
  describe('UTC day and month windows', () => {
    const orgRow = (
      monthlyCap: number | null,
      dailyCap: number | null = null,
    ) => ({
      monthlyCap,
      dailyCap,
      alertThresholdPct: null,
    });
    const windowStarts = () =>
      mockGroupBy.mock.calls.map(
        ([args]: any[]) => args.where.createdAt.gte as Date,
      );

    // Simulate a UTC-8 host without relying on `process.env.TZ`, which Vitest's
    // worker threads cannot change process-wide. Shift the local-time getters
    // back eight hours so buggy local-window code sees Los Angeles wall time.
    const shiftToLosAngeles = function (this: Date) {
      return new Date(this.getTime() - 8 * 60 * 60 * 1000);
    };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Date.prototype, 'getFullYear').mockImplementation(function (
        this: Date,
      ) {
        return shiftToLosAngeles.call(this).getUTCFullYear();
      });
      vi.spyOn(Date.prototype, 'getMonth').mockImplementation(function (
        this: Date,
      ) {
        return shiftToLosAngeles.call(this).getUTCMonth();
      });
      vi.spyOn(Date.prototype, 'getDate').mockImplementation(function (
        this: Date,
      ) {
        return shiftToLosAngeles.call(this).getUTCDate();
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it('reads the UTC day window at 07:00 UTC (23:00 the previous day in Los Angeles)', async () => {
      vi.setSystemTime(new Date('2026-12-12T07:00:00.000Z'));
      mockGetOrgBudget.mockResolvedValue(orgRow(null, 10));
      service = freshService();

      await service.checkBudget('utility', 'org-1', undefined, {
        checkOnly: true,
      });

      // At 07:00 UTC it is still Dec 11 in Los Angeles. The daily window must
      // start at 00:00 UTC on Dec 12, not at the server-local midnight (08:00
      // UTC on Dec 11), which would also count Dec 11 spend.
      expect(windowStarts()[1].toISOString()).toBe(
        '2026-12-12T00:00:00.000Z',
      );
    });

    it('reads the UTC month window on the first UTC day of the month', async () => {
      vi.setSystemTime(new Date('2026-12-01T07:00:00.000Z'));
      mockGetOrgBudget.mockResolvedValue(orgRow(10, null));
      service = freshService();

      await service.checkBudget('utility', 'org-1', undefined, {
        checkOnly: true,
      });

      // At 07:00 UTC on Dec 1 it is still Nov 30 in Los Angeles. A server-local
      // month window would start at 08:00 UTC on Nov 1 and count November's
      // spend against December's cap.
      expect(windowStarts()[0].toISOString()).toBe(
        '2026-12-01T00:00:00.000Z',
      );
    });

    it('reads UTC windows when rebuilding the alert accumulator', async () => {
      vi.setSystemTime(new Date('2026-12-12T07:00:00.000Z'));
      mockGetSettings.mockResolvedValue({ budgetSettings: {} });
      service = freshService();

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.01,
      });

      // _batchTotals (month, day), then _batchProviderTotals (month, day).
      const windows = windowStarts();
      expect(windows[0].toISOString()).toBe('2026-12-01T00:00:00.000Z');
      expect(windows[1].toISOString()).toBe('2026-12-12T00:00:00.000Z');
      expect(windows[2].toISOString()).toBe('2026-12-01T00:00:00.000Z');
      expect(windows[3].toISOString()).toBe('2026-12-12T00:00:00.000Z');
    });

    it('uses the UTC day window when admitting an in-flight lease', async () => {
      vi.setSystemTime(new Date('2026-12-12T07:00:00.000Z'));
      mockGetOrgBudget.mockResolvedValue(orgRow(null, 10));
      mockGroupBy.mockResolvedValue([
        { organizationId: 'org-1', _sum: { costUsd: 0.1 } },
      ]);
      service = freshService();

      const result = await service.checkBudget('utility', 'org-1');

      expect(result.allowed).toBe(true);
      expect(windowStarts()[1].toISOString()).toBe(
        '2026-12-12T00:00:00.000Z',
      );
    });

    it('keeps one alert accumulator across 02:00 and 09:00 UTC on the same UTC day', () => {
      vi.setSystemTime(new Date('2026-12-12T02:00:00.000Z'));
      const before = (service as any)._getAccumKey();
      vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'));
      const after = (service as any)._getAccumKey();

      expect(after).toBe(before);
    });

    it('rolls the alert accumulator at the UTC month boundary', () => {
      vi.setSystemTime(new Date('2026-12-31T23:30:00.000Z'));
      const december = (service as any)._getAccumKey();
      vi.setSystemTime(new Date('2027-01-01T00:30:00.000Z'));
      const january = (service as any)._getAccumKey();

      expect(january).not.toBe(december);
    });
  });

  describe('recordSpend', () => {
    it('persists spend log via AiSettingsService', async () => {
      await service.recordSpend({
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 100,
        outputTokens: 200,
        costUsd: 0.05,
      });
      expect(mockCreateSpendLog).toHaveBeenCalledTimes(1);
      expect(mockCreateSpendLog).toHaveBeenCalledWith(
        { data: expect.objectContaining({
          organizationId: 'org-1',
          provider: 'openai',
          model: 'gpt-4.1',
          scope: 'utility',
          costUsd: 0.05,
        }) },
      );
    });

    it('settles the admission lease by id in the same transaction', async () => {
      await service.recordSpend({
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 100,
        outputTokens: 200,
        costUsd: 0.05,
        reservationId: 'reservation-1',
      });

      expect(mockReservationDeleteMany).toHaveBeenCalledWith({
        where: { id: 'reservation-1', organizationId: 'org-1' },
      });
    });

    it('releases an abandoned lease by id', async () => {
      await service.releaseReservation('reservation-2');

      expect(mockReservationDeleteMany).toHaveBeenCalledWith({
        where: { id: 'reservation-2' },
      });
    });

    it('updates the in-memory accumulators', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100 },
      });
      service = freshService();

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 50,
        outputTokens: 50,
        costUsd: 0.01,
      });
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 50,
        outputTokens: 50,
        costUsd: 0.02,
      });

      const result = await service.checkBudget('utility', 'org-1');
      expect(result.allowed).toBe(true);
    });

    it('records spend without organizationId', async () => {
      await service.recordSpend({
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0.001,
      });
      expect(mockCreateSpendLog).toHaveBeenCalledTimes(1);
      const callArg = mockCreateSpendLog.mock.calls[0][0];
      expect(callArg.provider).toBe('openai');
      expect(callArg.model).toBe('gpt-4.1');
      expect(callArg.scope).toBe('utility');
      expect(callArg.organizationId).toBeUndefined();
    });

    it('derives cost from the pricing engine when costUsd is 0 (§6.1)', async () => {
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: 0,
      });
      expect(mockComputeCost).toHaveBeenCalledWith(1000, 500, 'gpt-4.1', 'openai');
      expect(mockCreateSpendLog).toHaveBeenCalledWith(
        { data: expect.objectContaining({ costUsd: 0.123 }) },
      );
    });

    it('prefers the caller-supplied cost over the pricing engine', async () => {
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: 0.07,
      });
      expect(mockComputeCost).not.toHaveBeenCalled();
      expect(mockCreateSpendLog).toHaveBeenCalledWith(
        { data: expect.objectContaining({ costUsd: 0.07 }) },
      );
    });

    it('prefers the engine price over the caller fallback estimate', async () => {
      mockComputeCost.mockReturnValue(90);
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'anthropic',
        model: 'claude-opus-4-1',
        scope: 'utility',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        costUsd: 0,
        fallbackCostUsd: 1.5,
      });
      expect(mockComputeCost).toHaveBeenCalledWith(
        1_000_000,
        1_000_000,
        'claude-opus-4-1',
        'anthropic',
      );
      expect(mockCreateSpendLog).toHaveBeenCalledWith(
        { data: expect.objectContaining({ costUsd: 90 }) },
      );
      expect(mockCreateSpendLog.mock.calls[0][0].data).not.toHaveProperty('fallbackCostUsd');
    });

    it('can be called multiple times in succession', async () => {
      for (let i = 0; i < 5; i++) {
        await service.recordSpend({
          organizationId: 'org-1',
          provider: 'openai',
          model: `gpt-4.1`,
          scope: 'utility',
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0.01,
        });
      }
      expect(mockCreateSpendLog).toHaveBeenCalledTimes(5);
    });
  });

  describe('creditSpend', () => {
    const charge = {
      id: 'media-charge-job-1',
      organizationId: 'org-1',
      userId: 'user-1',
      provider: 'luma',
      model: 'luma',
      scope: 'media',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0.04,
    };
    const credit = {
      organizationId: 'org-1',
      chargeId: 'media-charge-job-1',
      idempotencyKey: 'media-refund-job-1',
    };

    it('writes a compensating negative ledger row and restores the accumulator', async () => {
      mockGetSettings.mockResolvedValue({ budgetSettings: { monthlyCap: 100 } });
      service = freshService();

      await service.recordSpend({
        id: 'media-charge-job-1',
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'luma',
        model: 'luma',
        scope: 'media',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.04,
      });
      expect((service as any)._spendAccum.orgMonthly.get('org-1')).toBeCloseTo(0.04);
      mockFindUniqueSpendLog.mockResolvedValue(charge);

      await expect(service.creditSpend(credit)).resolves.toBe(true);

      expect(mockFindUniqueSpendLog).toHaveBeenCalledWith({
        where: { id: 'media-charge-job-1' },
      });
      expect(mockCreateSpendLog).toHaveBeenNthCalledWith(2, {
        data: expect.objectContaining({
          id: 'media-refund-job-1',
          organizationId: 'org-1',
          userId: 'user-1',
          provider: 'luma',
          model: 'luma',
          scope: 'media',
          costUsd: -0.04,
        }),
      });
      expect((service as any)._spendAccum.orgMonthly.get('org-1')).toBeCloseTo(0);
      expect((service as any)._spendAccum.providerMonthly.get('org-1::luma')).toBeCloseTo(0);
      expect(mockAdvisoryLock).toHaveBeenCalled();
    });

    it('dates the refund to the charge so it nets out in the charge window', async () => {
      const chargedAt = new Date('2026-11-30T23:30:00.000Z');
      mockFindUniqueSpendLog.mockResolvedValue({ ...charge, createdAt: chargedAt });

      await expect(service.creditSpend(credit)).resolves.toBe(true);

      expect(mockCreateSpendLog).toHaveBeenCalledWith({
        data: expect.objectContaining({
          id: 'media-refund-job-1',
          costUsd: -0.04,
          createdAt: chargedAt,
        }),
      });
    });

    it('records the deterministic charge id on the spend row', async () => {
      mockGetSettings.mockResolvedValue({ budgetSettings: { monthlyCap: 100 } });
      service = freshService();

      await service.recordSpend({
        id: 'media-charge-job-1',
        organizationId: 'org-1',
        provider: 'luma',
        model: 'luma',
        scope: 'media',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.04,
      });

      expect(mockCreateSpendLog).toHaveBeenCalledWith({
        data: expect.objectContaining({ id: 'media-charge-job-1', costUsd: 0.04 }),
      });
    });

    it('credits nothing when the job has no charge row', async () => {
      mockGetSettings.mockResolvedValue({ budgetSettings: { monthlyCap: 100 } });
      service = freshService();
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'replicate',
        model: 'replicate',
        scope: 'media',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.05,
      });
      expect((service as any)._spendAccum.orgMonthly.get('org-1')).toBeCloseTo(0.05);

      // A job that never wrote `media-charge-<id>` (Replicate Studio, HeyGen,
      // caption/slide pipelines) must not hand back headroom it never spent.
      await expect(service.creditSpend(credit)).resolves.toBe(false);

      expect(mockCreateSpendLog).toHaveBeenCalledTimes(1);
      expect((service as any)._spendAccum.orgMonthly.get('org-1')).toBeCloseTo(0.05);
    });

    it('does not credit a charge row owned by another organization', async () => {
      mockFindUniqueSpendLog.mockResolvedValue({ ...charge, organizationId: 'org-2' });

      await expect(service.creditSpend(credit)).resolves.toBe(false);
      expect(mockCreateSpendLog).not.toHaveBeenCalled();
    });

    it('does not credit a zero or negative charge row', async () => {
      mockFindUniqueSpendLog.mockResolvedValue({ ...charge, costUsd: 0 });

      await expect(service.creditSpend(credit)).resolves.toBe(false);
      expect(mockCreateSpendLog).not.toHaveBeenCalled();
    });

    it('is a no-op when the same credit was already written (P2002)', async () => {
      mockGetSettings.mockResolvedValue({ budgetSettings: { monthlyCap: 100 } });
      service = freshService();
      await service.recordSpend({
        id: 'media-charge-job-1',
        organizationId: 'org-1',
        provider: 'luma',
        model: 'luma',
        scope: 'media',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.04,
      });
      mockFindUniqueSpendLog.mockResolvedValue(charge);

      await expect(service.creditSpend(credit)).resolves.toBe(true);
      mockCreateSpendLog.mockRejectedValueOnce(
        Object.assign(new Error('duplicate id'), { code: 'P2002' }),
      );
      await expect(service.creditSpend(credit)).resolves.toBe(false);

      // The replay did not decrement the accumulator a second time.
      expect((service as any)._spendAccum.orgMonthly.get('org-1')).toBeCloseTo(0);
    });

    it('rethrows unexpected ledger failures', async () => {
      mockFindUniqueSpendLog.mockRejectedValueOnce(new Error('db down'));
      await expect(service.creditSpend(credit)).rejects.toThrow('db down');
      expect(mockCreateSpendLog).not.toHaveBeenCalled();
    });
  });

  describe('cost resolution (_resolveCost / pricing engine)', () => {
    it('uses fallbackCostUsd when the pricing engine has no entry for the model', async () => {
      mockComputeCost.mockImplementation(() => {
        throw new Error('Price not found for model: unknown-model');
      });
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'xai',
        model: 'unknown-model',
        scope: 'utility',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        costUsd: 0,
        fallbackCostUsd: 0.75,
      });
      expect(mockComputeCost).toHaveBeenCalledWith(
        1_000_000,
        1_000_000,
        'unknown-model',
        'xai',
      );
      expect(mockCreateSpendLog).toHaveBeenCalledWith(
        { data: expect.objectContaining({ costUsd: 0.75 }) },
      );
      expect(mockCreateSpendLog.mock.calls[0][0].data).not.toHaveProperty('fallbackCostUsd');
    });

    it('falls back to the caller cost when the pricing engine throws', async () => {
      mockComputeCost.mockImplementation(() => {
        throw new Error('pricing boom');
      });
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0,
      });
      expect(mockComputeCost).toHaveBeenCalled();
      // computeCost threw → cost stays at the caller-supplied 0
      expect(mockCreateSpendLog).toHaveBeenCalledWith(
        { data: expect.objectContaining({ costUsd: 0 }) },
      );
    });

    it('falls back to the caller cost when the pricing engine returns a non-number', async () => {
      mockComputeCost.mockReturnValue('not-a-number' as any);
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0,
      });
      expect(mockCreateSpendLog).toHaveBeenCalledWith(
        { data: expect.objectContaining({ costUsd: 0 }) },
      );
    });

    it('falls back to the caller cost when the pricing engine returns a negative number', async () => {
      mockComputeCost.mockReturnValue(-5);
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0,
      });
      expect(mockCreateSpendLog).toHaveBeenCalledWith(
        { data: expect.objectContaining({ costUsd: 0 }) },
      );
    });

    it('reuses the cached pricing engine across calls', async () => {
      mockComputeCost.mockReturnValue(0.5);
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
      });
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
      });
      expect(mockComputeCost).toHaveBeenCalledTimes(2);
    });
  });

  describe('budget alerts (threshold firing + dedupe)', () => {
    it('does not re-fire a monthly alert when the 60s accumulator refreshes', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(2026, 11, 12, 9, 0, 0));
        mockGetSettings.mockResolvedValue({
          budgetSettings: { monthlyCap: 100 },
        });
        mockGroupBy.mockResolvedValue([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 80 } },
        ]);
        service = freshService();

        const spend = (costUsd: number) =>
          service.recordSpend({
            organizationId: 'org-1',
            provider: 'openai',
            model: 'gpt-4.1',
            scope: 'utility',
            inputTokens: 0,
            outputTokens: 0,
            costUsd,
          });

        await spend(80);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);

        // Past SPEND_ACCUMULATOR_TTL: the accumulator is rebuilt from the
        // ledger, but the alert for this window already fired.
        vi.setSystemTime(new Date(2026, 11, 12, 9, 1, 1));
        await spend(10);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not resend a monthly alert after a restart when instances share the dedupe store', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'));
        mockGetSettings.mockResolvedValue({
          budgetSettings: { monthlyCap: 100 },
        });
        mockGroupBy.mockResolvedValue([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 80 } },
        ]);

        const spend = (target: BudgetService) =>
          target.recordSpend({
            organizationId: 'org-1',
            provider: 'openai',
            model: 'gpt-4.1',
            scope: 'utility',
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 10,
          });

        // The first instance (or process) sends the window's alert.
        await spend(freshService());
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);

        // A fresh instance simulates a restart/redeploy: the ledger is still at
        // 80%, but the shared store remembers this window already alerted.
        await spend(freshService());
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends once when two instances record spend in the same window', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'));
        mockGetSettings.mockResolvedValue({
          budgetSettings: { monthlyCap: 100 },
        });
        mockGroupBy.mockResolvedValue([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 80 } },
        ]);

        const spend = (target: BudgetService) =>
          target.recordSpend({
            organizationId: 'org-1',
            provider: 'openai',
            model: 'gpt-4.1',
            scope: 'utility',
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 10,
          });

        const instances = [freshService(), freshService()];
        await Promise.all(instances.map(spend));

        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('expires the Redis dedupe key at the end of the UTC window', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'));
        mockGetSettings.mockResolvedValue({
          budgetSettings: { dailyCap: 50 },
        });
        mockGroupBy.mockResolvedValue([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 80 } },
        ]);

        await freshService().recordSpend({
          organizationId: 'org-1',
          provider: 'openai',
          model: 'gpt-4.1',
          scope: 'utility',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 10,
        });

        const secondsUntilEndOfUtcDay = Math.ceil(
          (Date.UTC(2026, 11, 13) - Date.now()) / 1000,
        );
        expect(mockRedis.set).toHaveBeenCalledWith(
          'ai:budget:alert:global:daily:2026-11-12',
          '1',
          'EX',
          secondsUntilEndOfUtcDay,
          'NX',
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('falls back to in-process dedupe when Redis is not configured', async () => {
      const savedRedisUrl = process.env.REDIS_URL;
      delete process.env.REDIS_URL;
      try {
        mockGetSettings.mockResolvedValue({
          budgetSettings: { monthlyCap: 100 },
        });
        mockGroupBy.mockResolvedValue([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 80 } },
        ]);

        const instance = freshService();
        const spend = () =>
          instance.recordSpend({
            organizationId: 'org-1',
            provider: 'openai',
            model: 'gpt-4.1',
            scope: 'utility',
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 10,
          });

        await spend();
        await spend();

        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);
        expect(mockRedis.set).not.toHaveBeenCalled();
      } finally {
        process.env.REDIS_URL = savedRedisUrl;
      }
    });

    it('does not duplicate alerts when a Redis claim fails', async () => {
      mockRedis.set.mockRejectedValueOnce(new Error('redis down'));
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100 },
      });
      mockGroupBy.mockResolvedValue([
        { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 80 } },
      ]);

      const instance = freshService();
      const spend = () =>
        instance.recordSpend({
          organizationId: 'org-1',
          provider: 'openai',
          model: 'gpt-4.1',
          scope: 'utility',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 10,
        });

      await spend();
      await spend();

      expect(
        mockNotificationService.notifyBudgetThreshold,
      ).toHaveBeenCalledTimes(1);
    });

    it('keeps one monthly alert across UTC days and fires again in a new UTC month', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'));
        mockGetSettings.mockResolvedValue({
          budgetSettings: { monthlyCap: 100 },
        });
        mockGroupBy.mockResolvedValue([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 80 } },
        ]);
        service = freshService();

        const spend = (costUsd: number) =>
          service.recordSpend({
            organizationId: 'org-1',
            provider: 'openai',
            model: 'gpt-4.1',
            scope: 'utility',
            inputTokens: 0,
            outputTokens: 0,
            costUsd,
          });

        await spend(10);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);

        // Same UTC month, next day: the monthly alert already fired.
        vi.setSystemTime(new Date('2026-12-13T09:00:00.000Z'));
        await spend(10);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);

        // New UTC month: the monthly window rolls and alerts again.
        vi.setSystemTime(new Date('2027-01-01T09:00:00.000Z'));
        await spend(10);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps one daily-cap alert per UTC day and fires again the next UTC day', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'));
        mockGetSettings.mockResolvedValue({
          budgetSettings: { dailyCap: 50 },
        });
        mockGroupBy.mockResolvedValue([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 80 } },
        ]);
        service = freshService();

        const spend = (costUsd: number) =>
          service.recordSpend({
            organizationId: 'org-1',
            provider: 'openai',
            model: 'gpt-4.1',
            scope: 'utility',
            inputTokens: 0,
            outputTokens: 0,
            costUsd,
          });

        await spend(10);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);

        // Past SPEND_ACCUMULATOR_TTL on the same UTC day: no re-fire.
        vi.setSystemTime(new Date('2026-12-12T09:01:01.000Z'));
        await spend(10);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);

        // New UTC day: the daily-cap alert fires again.
        vi.setSystemTime(new Date('2026-12-13T09:00:00.000Z'));
        await spend(10);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keys an alert by the accumulator window when the clock crosses midnight mid-spend', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-31T23:59:59.900Z'));
        mockGetSettings.mockImplementation(async () => {
          // The accumulator already read December's totals. Advancing the clock
          // here (as an await can) must not re-key the alert to January, or
          // January's real crossing is deduped before it can alert.
          vi.setSystemTime(new Date('2027-01-01T00:00:00.100Z'));
          return { budgetSettings: { monthlyCap: 100 } };
        });
        mockGroupBy.mockResolvedValue([]);
        service = freshService();

        const spend = (costUsd: number) =>
          service.recordSpend({
            organizationId: 'org-1',
            provider: 'openai',
            model: 'gpt-4.1',
            scope: 'utility',
            inputTokens: 0,
            outputTokens: 0,
            costUsd,
          });

        await spend(80);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(1);

        // January now rebuilds from January's (empty) ledger and alerts on its
        // own first crossing instead of reusing December's dedupe entry.
        await spend(80);
        expect(
          mockNotificationService.notifyBudgetThreshold,
        ).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fires a global-monthly budget alert once when crossing the 80% threshold', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100 },
      });
      service = freshService();

      // globalMonthly starts at 0 (empty ledger); a single $80 spend hits 80% of $100.
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 80,
      });
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledTimes(1);
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledWith(
        'org-1',
        'utility',
        80,
      );

      // A second spend crosses again but the alert key is already fired → no re-notify.
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 10,
      });
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledTimes(1);
    });

    it('does not fire a global-monthly alert below the threshold', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100 },
      });
      service = freshService();

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 50,
      });
      expect(mockNotificationService.notifyBudgetThreshold).not.toHaveBeenCalled();
    });

    it('honors a custom alertThresholdPct', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100, alertThresholdPct: 0.5 },
      });
      service = freshService();

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 50,
      });
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledTimes(1);
    });

    it('fires a per-org monthly alert, normalizing a legacy percent-style threshold (>1)', async () => {
      mockGetOrgBudget.mockResolvedValue({ monthlyCap: 100, dailyCap: null, alertThresholdPct: 80 });
      service = freshService();

      // rawOrgThreshold 80 > 1 → normalized to 0.8; $80 hits the per-org alert.
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 80,
      });
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledWith(
        'org-1',
        'utility',
        80,
      );
    });

    it('fires a per-org monthly alert using the default (sub-1) threshold and pre-existing ledger spend', async () => {
      // Seed the accumulator from the DB: org-1 already spent $40 this month/day.
      mockGroupBy
        .mockResolvedValueOnce([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 40 } },
        ])
        .mockResolvedValueOnce([
          { organizationId: 'org-1', scope: 'utility', _sum: { costUsd: 40 } },
        ]);
      mockGetOrgBudget.mockResolvedValue({ monthlyCap: 100, dailyCap: null, alertThresholdPct: null });
      service = freshService();

      // 40 (ledger) + 40 (this spend) = 80 ≥ 100 * 0.8 default → fires.
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 40,
      });
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledWith(
        'org-1',
        'utility',
        80,
      );
    });

    it('fires a global daily-cap alert when exceeded', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { dailyCap: 50 },
      });
      service = freshService();

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 50,
      });
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledWith(
        'org-1',
        'daily_cap',
        100,
      );
    });

    it('fires a per-org daily-cap alert when exceeded', async () => {
      mockGetOrgBudget.mockResolvedValue({ monthlyCap: null, dailyCap: 25, alertThresholdPct: null });
      service = freshService();

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 25,
      });
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledWith(
        'org-1',
        'daily_cap',
        100,
      );
    });

    it('does not notify when a cap is crossed but no organizationId is present', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100 },
      });
      service = freshService();

      await service.recordSpend({
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 80,
      });
      // global-monthly threshold crossed and logged, but notify is org-gated.
      expect(mockNotificationService.notifyBudgetThreshold).not.toHaveBeenCalled();
    });

    it('swallows a NotificationService failure without throwing', async () => {
      mockGetSettings.mockResolvedValue({
        budgetSettings: { monthlyCap: 100 },
      });
      mockNotificationService.notifyBudgetThreshold.mockRejectedValueOnce(
        new Error('notify down'),
      );
      service = freshService();

      await expect(
        service.recordSpend({
          organizationId: 'org-1',
          provider: 'openai',
          model: 'gpt-4.1',
          scope: 'utility',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 80,
        }),
      ).resolves.toBeUndefined();
    });

    it('fires provider-scoped monthly alerts independently per provider', async () => {
      mockFindFirstProviderConfig.mockImplementation((args: any) => {
        return Promise.resolve({
          identifier: args.where.identifier,
          budgetMonthlyCap: 100,
          budgetDailyCap: null,
          budgetAlertThresholdPct: 0.8,
        });
      });
      mockGetSettings.mockResolvedValue({ budgetSettings: {} });
      service = freshService();

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 80,
      });

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'anthropic',
        model: 'claude-3',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 80,
      });

      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledTimes(2);
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledWith(
        'org-1',
        'utility',
        80,
        'openai',
      );
      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledWith(
        'org-1',
        'utility',
        80,
        'anthropic',
      );
    });

    it('fires a provider-scoped daily-cap alert when exceeded', async () => {
      mockFindFirstProviderConfig.mockResolvedValue({
        identifier: 'openai',
        budgetMonthlyCap: null,
        budgetDailyCap: 10,
        budgetAlertThresholdPct: null,
      });
      mockGetSettings.mockResolvedValue({ budgetSettings: {} });
      service = freshService();

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 10,
      });

      expect(mockNotificationService.notifyBudgetThreshold).toHaveBeenCalledWith(
        'org-1',
        'daily_cap',
        100,
        'openai',
      );
    });

    it('logs and skips tracking when the provider accumulator map overflows', async () => {
      const warn = vi.fn();
      (service as any)._logger.warn = warn;

      // Initialize the accumulator.
      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'seed',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.001,
      });

      const providerMonthly = (service as any)._spendAccum.providerMonthly;
      // Fill the map up to its size limit (seed + 49,999 other keys).
      for (let i = 0; i < 49_999; i++) {
        providerMonthly.set(`org::p${i}`, 0);
      }

      await service.recordSpend({
        organizationId: 'org-1',
        provider: 'new',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.001,
      });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('provider map size'),
      );
      expect(providerMonthly.has('org-1::new')).toBe(false);
    });
  });
});
