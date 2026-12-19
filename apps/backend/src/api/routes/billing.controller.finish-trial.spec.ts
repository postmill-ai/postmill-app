import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PaymentsUnsupportedOperationError } from '@postmill-ai/provider-kernel';
import { BillingController } from './billing.controller';

describe('BillingController — POST /finish-trial', () => {
  const org = { id: 'org-1', name: 'Test Org' } as any;

  function buildController(finishTrial = vi.fn().mockResolvedValue(undefined)) {
    const subscriptionService = {};
    const paymentsService = { finishTrial };
    const notificationService = {};
    const controller = new BillingController(
      subscriptionService as any,
      paymentsService as any,
      notificationService as any
    );
    return { controller, finishTrial };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('acknowledges only after the provider has finished the trial', async () => {
    const { controller, finishTrial } = buildController();

    await expect(controller.finishTrial(org)).resolves.toEqual({ finish: true });
    expect(finishTrial).toHaveBeenCalledWith(org);
  });

  it.each([
    ['missing customer', new BadRequestException('No payment customer found for this organization')],
    ['unsupported provider', new PaymentsUnsupportedOperationError('paypal', 'finishTrial')],
    ['provider failure', new Error('stripe unavailable')],
  ])('propagates a %s instead of reporting success', async (_label, error) => {
    const { controller, finishTrial } = buildController(vi.fn().mockRejectedValue(error));

    await expect(controller.finishTrial(org)).rejects.toBe(error);
    expect(finishTrial).toHaveBeenCalledWith(org);
  });
});
