import { describe, expect, it, vi, beforeEach } from 'vitest';
import { BillingCancellationService } from './billing-cancellation.service';

const org = { id: 'org-1', name: 'Org <script>' } as any;
const user = { id: 'user-1', email: 'owner@example.com' } as any;

function build() {
  const payments = {
    cancelAtPeriodEnd: vi.fn().mockResolvedValue({ cancel_at: new Date('2031-01-01') }),
    resumeSubscription: vi.fn().mockResolvedValue({}),
  };
  const subscriptions = {
    getSubscription: vi.fn().mockResolvedValue({ subscriptionTier: 'TEAM', cancelAt: null }),
  };
  const feedback = {
    recordAfterCancellation: vi.fn().mockResolvedValue({ stored: true }),
    recordScheduledCancellationFeedback: vi.fn().mockResolvedValue({ stored: true }),
  };
  const notifications = { sendEmail: vi.fn().mockResolvedValue(undefined) };
  const service = new BillingCancellationService(
    payments as any,
    subscriptions as any,
    feedback as any,
    notifications as any
  );
  return { service, payments, subscriptions, feedback, notifications };
}

beforeEach(() => vi.clearAllMocks());

describe('BillingCancellationService', () => {
  it('cancels first, then stores structured feedback and notifies the operator', async () => {
    const { service, payments, feedback, notifications } = build();
    const input = { reason: 'too_expensive', feedback: '<short>' };

    await service.cancel(org, user, input);

    expect(payments.cancelAtPeriodEnd).toHaveBeenCalledWith('org-1');
    expect(feedback.recordAfterCancellation).toHaveBeenCalledWith('org-1', 'user-1', input, 'TEAM');
    expect(notifications.sendEmail).toHaveBeenCalledWith(
      process.env.EMAIL_FROM_ADDRESS,
      'Subscription Cancelled',
      expect.stringContaining('Org &lt;script&gt;'),
      user.email
    );
    expect(notifications.sendEmail.mock.calls[0][2]).toContain('&lt;short&gt;');
    expect(payments.cancelAtPeriodEnd.mock.invocationCallOrder[0]).toBeLessThan(
      feedback.recordAfterCancellation.mock.invocationCallOrder[0]
    );
  });

  it('does not fail a successful cancellation when side effects fail', async () => {
    const { service, feedback, notifications } = build();
    feedback.recordAfterCancellation.mockRejectedValue(new Error('db down'));
    notifications.sendEmail.mockRejectedValue(new Error('mail down'));

    await expect(
      service.cancel(org, user, { reason: 'other', feedback: 'x' })
    ).resolves.toEqual({ cancel_at: new Date('2031-01-01') });
  });

  it('skips persistence when feedback is empty and never sends cancellation email on resume', async () => {
    const { service, payments, feedback, notifications } = build();

    await service.cancel(org, user, {});
    expect(feedback.recordAfterCancellation).not.toHaveBeenCalled();

    notifications.sendEmail.mockClear();
    await service.resume('org-1');
    expect(payments.resumeSubscription).toHaveBeenCalledWith('org-1');
    expect(notifications.sendEmail).not.toHaveBeenCalled();
  });

  it('uses the scheduled-cancellation path for email-link feedback', async () => {
    const { service, payments, feedback } = build();
    const input = { reason: 'not_using' };

    await service.submitFeedback('org-1', 'user-1', input);

    expect(feedback.recordScheduledCancellationFeedback).toHaveBeenCalledWith('org-1', 'user-1', input);
    expect(payments.cancelAtPeriodEnd).not.toHaveBeenCalled();
  });
});
