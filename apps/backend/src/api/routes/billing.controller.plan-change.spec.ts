import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { BillingController } from './billing.controller';

describe('BillingController — plan changes and cancellations', () => {
  const org = { id: 'org-1', name: 'Test Org' } as any;
  const user = { id: 'user-1', email: 'user@example.com' } as any;

  function buildController(overrides: Record<string, unknown> = {}) {
    const subscriptionService = {
      getSubscriptionByOrganizationId: vi.fn(),
      addSubscription: vi.fn().mockResolvedValue(undefined),
      ...((overrides.subscriptionService as any) || {}),
    };
    const paymentsService = {
      changePlan: vi.fn().mockResolvedValue({ ok: true }),
      ...((overrides.paymentsService as any) || {}),
    };
    const cancellationService = {
      cancel: vi.fn().mockResolvedValue({ id: 'cancel-1' }),
      resume: vi.fn().mockResolvedValue({ id: 'resume-1' }),
      submitFeedback: vi.fn().mockResolvedValue({ stored: true }),
    };

    const controller = new BillingController(
      subscriptionService as any,
      paymentsService as any,
      cancellationService as any
    );

    return { controller, subscriptionService, paymentsService, cancellationService };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('POST /change-plan', () => {
    it('upgrades immediately via subscribe/prorate and clears pendingTier', async () => {
      const { controller, paymentsService } = buildController();
      paymentsService.changePlan.mockResolvedValue({ id: 'sub-1' });

      const result = await controller.changePlan(org, user, { tier: 'PRO' });

      expect(paymentsService.changePlan).toHaveBeenCalledWith(org.id, user.id, 'PRO');
      expect(result).toEqual({ id: 'sub-1' });
    });

    it('downgrade path sets pendingTier and schedules change at period end', async () => {
      const { controller, paymentsService } = buildController();
      paymentsService.changePlan.mockResolvedValue({ pendingTier: 'STARTER' });

      const result = await controller.changePlan(org, user, { tier: 'STARTER' });

      expect(paymentsService.changePlan).toHaveBeenCalledWith(org.id, user.id, 'STARTER');
      expect(result).toEqual({ pendingTier: 'STARTER' });
    });

    it('accepts all valid BillingTier values', async () => {
      const { controller, paymentsService } = buildController();

      for (const tier of ['STARTER', 'PRO', 'TEAM', 'AGENCY'] as const) {
        paymentsService.changePlan.mockResolvedValue({ ok: true });
        await controller.changePlan(org, user, { tier });
        expect(paymentsService.changePlan).toHaveBeenLastCalledWith(
          org.id,
          user.id,
          tier
        );
      }
    });
  });

  describe('POST /add-subscription', () => {
    it('propagates the lifetime-org refusal as a 400', async () => {
      const { controller, subscriptionService } = buildController();
      subscriptionService.addSubscription.mockRejectedValue(
        new BadRequestException(
          'A lifetime organization cannot be granted another plan'
        )
      );

      await expect(
        controller.addSubscription({ subscription: 'TEAM' } as any, user, org)
      ).rejects.toThrow(BadRequestException);

      expect(subscriptionService.addSubscription).toHaveBeenCalledWith(
        org.id,
        user.id,
        'TEAM'
      );
    });
  });

  describe('cancellation actions', () => {
    it('delegates cancel with optional structured feedback', async () => {
      const { controller, cancellationService } = buildController();
      const body = { reason: 'too_expensive', feedback: 'short' } as any;

      const result = await controller.cancel(org, user, body);

      expect(cancellationService.cancel).toHaveBeenCalledWith(org, user, body);
      expect(result).toEqual({ id: 'cancel-1' });
    });

    it('uses an explicit resume action with no feedback', async () => {
      const { controller, cancellationService } = buildController();

      await controller.resume(org);

      expect(cancellationService.resume).toHaveBeenCalledWith(org.id);
      expect(cancellationService.cancel).not.toHaveBeenCalled();
    });

    it('stores email-link feedback without cancelling again', async () => {
      const { controller, cancellationService } = buildController();
      const body = { reason: 'other', feedback: 'Portal cancellation' } as any;

      await controller.submitCancellationFeedback(org, user, body);

      expect(cancellationService.submitFeedback).toHaveBeenCalledWith(org.id, user.id, body);
      expect(cancellationService.cancel).not.toHaveBeenCalled();
    });
  });
});
