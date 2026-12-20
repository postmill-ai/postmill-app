import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCreateSpendLog = vi.fn().mockResolvedValue(undefined);
const mockGroupBy = vi.fn().mockResolvedValue([]);
const mockFindFirstProviderConfig = vi.fn().mockResolvedValue(null);
const mockGetOrgBudget = vi.fn().mockResolvedValue(null);
const mockGetSettings = vi.fn().mockResolvedValue(null);

const mockRedis = vi.hoisted(() => ({
  set: vi.fn().mockResolvedValue('OK'),
}));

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

// Deliberately NOT mocking @reaatech/agent-budget-pricing: these specs exercise the real
// 0.2.0 PricingEngine against BudgetService._resolveCost.

import { BudgetService } from './budget.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';

const mockTx = {
  $executeRaw: vi.fn().mockResolvedValue(undefined),
  aISpendLog: {
    groupBy: mockGroupBy,
    create: mockCreateSpendLog,
  },
  aIBudgetReservation: {
    groupBy: mockGroupBy,
    create: vi.fn().mockResolvedValue({ id: 'reservation-1' }),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    findFirst: vi.fn().mockResolvedValue(null),
  },
};
const mockTransaction = {
  model: {
    $transaction: vi.fn(async (callback: any) => callback(mockTx)),
  },
};
const mockReservationRepo = {
  model: { aIBudgetReservation: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) } },
};
const mockOrgProviderRepo = {
  model: { aIOrgProviderConfig: { findFirst: mockFindFirstProviderConfig } },
};
const mockSpendLogRepo = {
  model: { aISpendLog: { groupBy: mockGroupBy } },
};
const mockNotificationService = {
  notifyBudgetThreshold: vi.fn().mockResolvedValue(undefined),
};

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

describe('BudgetService pricing with real @reaatech/agent-budget-pricing 0.2.0', () => {
  let service: BudgetService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateSpendLog.mockResolvedValue(undefined);
    mockGroupBy.mockResolvedValue([]);
    mockFindFirstProviderConfig.mockResolvedValue(null);
    mockGetOrgBudget.mockResolvedValue(null);
    mockGetSettings.mockResolvedValue(null);
    service = freshService();
  });

  it('derives cost for a known model', async () => {
    await service.recordSpend({
      organizationId: 'org-1',
      provider: 'openai',
      model: 'gpt-4.1',
      scope: 'utility',
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0,
    });

    expect(mockCreateSpendLog).toHaveBeenCalledWith({
      data: expect.objectContaining({ costUsd: expect.closeTo(0.006) }),
    });
  });

  it('derives cost for a cache-priced model without failing validation', async () => {
    await service.recordSpend({
      organizationId: 'org-1',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      scope: 'utility',
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0,
    });

    expect(mockCreateSpendLog).toHaveBeenCalledWith({
      data: expect.objectContaining({ costUsd: expect.closeTo(0.0105) }),
    });
  });

  it('falls back to the caller cost instead of failing when a model is missing from the pricing table', async () => {
    await expect(
      service.recordSpend({
        organizationId: 'org-1',
        provider: 'openai',
        model: 'model-not-in-table',
        scope: 'utility',
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: 0,
      }),
    ).resolves.toBeUndefined();

    expect(mockCreateSpendLog).toHaveBeenCalledWith({
      data: expect.objectContaining({ model: 'model-not-in-table', costUsd: 0 }),
    });
  });

  it('keeps a caller-supplied cost for a missing model without consulting pricing', async () => {
    await service.recordSpend({
      organizationId: 'org-1',
      provider: 'openai',
      model: 'model-not-in-table',
      scope: 'utility',
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0.02,
    });

    expect(mockCreateSpendLog).toHaveBeenCalledWith({
      data: expect.objectContaining({ costUsd: 0.02 }),
    });
  });

  it('prices an admission lease with the real model rate and returns null for an unlisted model (KAN-2820)', async () => {
    const lease = await service.estimateCost({
      provider: 'anthropic',
      model: 'claude-opus-4-1',
      inputTokens: 1000,
      outputTokens: 1000,
    });
    expect(lease).toBeCloseTo(0.09);

    const unlisted = await service.estimateCost({
      provider: 'anthropic',
      model: 'model-not-in-table',
      inputTokens: 1000,
      outputTokens: 1000,
    });
    expect(unlisted).toBeNull();
  });
});
