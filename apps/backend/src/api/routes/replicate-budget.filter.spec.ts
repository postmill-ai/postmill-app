import { describe, it, expect, vi } from 'vitest';
import { ArgumentsHost } from '@nestjs/common';
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { ReplicateBudgetFilter } from './replicate-budget.filter';

describe('ReplicateBudgetFilter — 429 budget envelope', () => {
  const makeHost = () => {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const response = { status, json };
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;
    return { host, status, json };
  };

  it('maps an org budget refusal to 429 with the reason as the message', () => {
    const filter = new ReplicateBudgetFilter();
    const { host, status, json } = makeHost();

    filter.catch(new BudgetExceeded('org_budget_exceeded', 'media', 'org-1'), host);

    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({
      statusCode: 429,
      error: 'BudgetExceeded',
      message: 'org_budget_exceeded',
    });
  });

  it('preserves a provider budget refusal reason', () => {
    const filter = new ReplicateBudgetFilter();
    const { host, status, json } = makeHost();

    filter.catch(
      new BudgetExceeded('provider_budget_exceeded', 'media', 'org-1'),
      host,
    );

    expect(status).toHaveBeenCalledWith(429);
    expect(json.mock.calls[0][0].message).toBe('provider_budget_exceeded');
  });
});
