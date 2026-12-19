import { describe, it, expect } from 'vitest';
import { BudgetController } from '@reaatech/agent-budget-engine';
import { PricingEngine } from '@reaatech/agent-budget-pricing';
import { SpendStore } from '@reaatech/agent-budget-spend-tracker';
import {
  BudgetError,
  BudgetErrorCode,
  BudgetScope,
  EnforcementAction,
} from '@reaatech/agent-budget-types';
import { TelemetryService } from './telemetry.service';

const ORG_BUDGET = {
  scopeType: BudgetScope.Org,
  scopeKey: 'org-1',
  limit: 10,
  policy: { softCap: 0.8, hardCap: 1 },
};

const SPEND_ENTRY = {
  requestId: 'req-1',
  scopeType: BudgetScope.Org,
  scopeKey: 'org-1',
  cost: 10,
  inputTokens: 1000,
  outputTokens: 500,
  modelId: 'gpt-4.1',
  provider: 'openai',
  timestamp: new Date('2026-12-18T00:00:00Z'),
};

describe('@reaatech/agent-budget 0.2.0 real-class compatibility', () => {
  describe('BudgetController fail-closed enforcement', () => {
    it('allows an org with a normal budget and a known model', () => {
      const store = new SpendStore();
      const controller = new BudgetController({ spendTracker: store });
      controller.defineBudget(ORG_BUDGET);

      const result = controller.check({
        scopeType: BudgetScope.Org,
        scopeKey: 'org-1',
        estimatedCost: 0.05,
        modelId: 'gpt-4.1',
        tools: [],
      });

      expect(result.allowed).toBe(true);
      expect(result.action).toBe(EnforcementAction.Allow);
    });

    it('denies an org that is over budget', () => {
      const store = new SpendStore();
      const controller = new BudgetController({ spendTracker: store });
      controller.defineBudget(ORG_BUDGET);
      controller.record(SPEND_ENTRY);

      const result = controller.check({
        scopeType: BudgetScope.Org,
        scopeKey: 'org-1',
        estimatedCost: 0.01,
        modelId: 'gpt-4.1',
        tools: [],
      });

      expect(result.allowed).toBe(false);
      expect(result.action).toBe(EnforcementAction.HardStop);
      expect(result.reason).toBe('Hard cap exceeded');
    });

    it('denies an unbudgeted scope by default (fail-closed)', () => {
      const controller = new BudgetController({ spendTracker: new SpendStore() });
      const result = controller.check({
        scopeType: BudgetScope.Org,
        scopeKey: 'org-without-budget',
        estimatedCost: 0.05,
        modelId: 'gpt-4.1',
        tools: [],
      });

      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('No budget defined for scope');
    });
  });

  describe('PricingEngine price lookup', () => {
    it('prices a known model', () => {
      const pricing = new PricingEngine();
      expect(pricing.computeCost(1000, 500, 'gpt-4.1', 'openai')).toBeCloseTo(0.006);
    });

    it('prices a cache-capable model without cache token options', () => {
      const pricing = new PricingEngine();
      // claude-sonnet-4 has cacheRead/cacheWrite rates; omitted cache tokens bill all
      // input at the standard input rate and must not fail validation.
      expect(pricing.computeCost(1000, 500, 'claude-sonnet-4', 'anthropic')).toBeCloseTo(0.0105);
    });

    it('throws a typed NotFound error for a model missing from its table', () => {
      const pricing = new PricingEngine();
      let caught: unknown;
      try {
        pricing.computeCost(1000, 500, 'not-in-table-model', 'openai');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BudgetError);
      expect((caught as BudgetError).code).toBe(BudgetErrorCode.NotFound);
    });
  });

  describe('TelemetryService real otel bridge', () => {
    it('records a scoped GenAI span through the real 0.2.0 SpanListener', async () => {
      const service = new TelemetryService();
      const ok = await service.recordSpanSpend({
        'gen_ai.request.model': 'gpt-4.1',
        'gen_ai.system': 'openai',
        'gen_ai.usage.input_tokens': 1000,
        'gen_ai.usage.output_tokens': 500,
        'llm.cost.total_usd': 0.006,
        'budget.scope_type': BudgetScope.Org,
        'budget.scope_key': 'org-1',
      });
      expect(ok).toBe(true);

      const listener = await (service as any)._getSpanListener();
      const controller = (listener as any).options.controller;
      expect(
        controller.options.spendTracker.getSpend(BudgetScope.Org, 'org-1'),
      ).toBeCloseTo(0.006);
    });

    it('does not throw when the span has no valid scope', async () => {
      const service = new TelemetryService();
      await expect(
        service.recordSpanSpend({
          'gen_ai.request.model': 'gpt-4.1',
          'gen_ai.system': 'openai',
          'gen_ai.usage.input_tokens': 10,
          'gen_ai.usage.output_tokens': 5,
          'llm.cost.total_usd': 0.001,
        }),
      ).resolves.toBe(true);
    });
  });
});
