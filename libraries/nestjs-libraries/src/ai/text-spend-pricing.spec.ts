import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCreateSpendLog = vi.fn().mockResolvedValue(undefined);
const mockGroupBy = vi.fn().mockResolvedValue([]);

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: vi.fn().mockResolvedValue('OK') },
}));

import { BudgetService } from './governance/budget.service';
import { AIModelProvider } from './ai-model.provider';

// Text spend from AIModelProvider goes through the real BudgetService and the
// real @reaatech/agent-budget-pricing PricingEngine (not mocked), proving the
// recorded amount tracks provider/model pricing and only falls back to the
// provider's flat estimate for models the engine cannot price.
function makeBudget() {
  const settingsManager = { getSettings: async () => ({ budgetSettings: {} }) };
  const aiSettings = {
    createSpendLog: mockCreateSpendLog,
    getOrgBudget: async () => null,
  };
  const orgProviderRepo = {
    model: { aIOrgProviderConfig: { findFirst: async () => null } },
  };
  const spendLogRepo = { model: { aISpendLog: { groupBy: mockGroupBy } } };
  const notification = { notifyBudgetThreshold: async () => undefined };
  const reservationRepo = {
    model: { aIBudgetReservation: { deleteMany: async () => ({ count: 0 }) } },
  };
  const tx = {
    model: {
      $transaction: async (cb: any) =>
        cb({
          $executeRaw: async () => undefined,
          aISpendLog: {
            create: mockCreateSpendLog,
            groupBy: mockGroupBy,
            findUnique: async () => null,
          },
          aIBudgetReservation: {
            deleteMany: async () => ({ count: 0 }),
            groupBy: mockGroupBy,
            create: async () => ({ id: 'reservation-1' }),
            findFirst: async () => null,
          },
        }),
    },
  };
  return new BudgetService(
    settingsManager as any,
    aiSettings as any,
    orgProviderRepo as any,
    spendLogRepo as any,
    notification as any,
    reservationRepo as any,
    tx as any,
  );
}

function makeProvider(budget: BudgetService) {
  return new AIModelProvider(
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    budget,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
  );
}

describe('text spend pricing (AIModelProvider -> BudgetService)', () => {
  beforeEach(() => {
    mockCreateSpendLog.mockClear();
    mockGroupBy.mockClear();
  });

  it('records a known large model at the pricing engine price', async () => {
    const provider = makeProvider(makeBudget());
    const span = { setAttribute: vi.fn() };

    const recorded = await (provider as any)._recordUsage({
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      span,
      orgId: 'org-1',
      providerId: 'anthropic',
      modelId: 'claude-opus-4-1',
      scope: 'utility',
    });

    expect(recorded).toBe(true);
    expect(mockCreateSpendLog).toHaveBeenCalledTimes(1);
    const data = mockCreateSpendLog.mock.calls[0][0].data;
    // claude-opus-4-1: $15/1M input + $75/1M output (not the flat $0.25/$1.25 estimate)
    expect(data.costUsd).toBeCloseTo(90);
    expect(data.costUsd).not.toBeCloseTo(1.5);
  });

  it('falls back to the provider estimate when the pricing engine has no entry', async () => {
    const provider = makeProvider(makeBudget());
    const span = { setAttribute: vi.fn() };
    const warn = vi.spyOn((provider as any)._budget._logger, 'warn').mockImplementation(() => undefined);

    const recorded = await (provider as any)._recordUsage({
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      span,
      orgId: 'org-1',
      providerId: 'xai',
      modelId: 'unpriced-model',
      scope: 'utility',
    });

    expect(recorded).toBe(true);
    const data = mockCreateSpendLog.mock.calls[0][0].data;
    // xai is absent from PROVIDER_PRICING -> generic OpenAI fallback table ($0.15/$0.60 per 1M)
    expect(data.costUsd).toBeCloseTo(0.75);
    warn.mockRestore();
  });
});
