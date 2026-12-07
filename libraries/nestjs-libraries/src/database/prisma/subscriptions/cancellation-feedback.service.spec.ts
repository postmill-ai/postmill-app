import { describe, expect, it, vi, beforeEach } from 'vitest';
import { CancellationFeedbackService } from './cancellation-feedback.service';

function build() {
  const repository = { create: vi.fn().mockResolvedValue({ id: 'feedback-1' }) };
  const subscriptions = {
    getSubscription: vi.fn().mockResolvedValue({ subscriptionTier: 'PRO', cancelAt: new Date('2031-01-01') }),
  };
  const service = new CancellationFeedbackService(repository as any, subscriptions as any);
  return { service, repository, subscriptions };
}

beforeEach(() => vi.clearAllMocks());

describe('CancellationFeedbackService', () => {
  it('persists org, user, plan, reason and trimmed feedback', async () => {
    const { service, repository } = build();

    await expect(
      service.recordAfterCancellation('org-1', 'user-1', {
        reason: 'technical_issues', feedback: '  Details  ',
      }, 'PRO')
    ).resolves.toEqual({ stored: true, id: 'feedback-1' });

    expect(repository.create).toHaveBeenCalledWith({
      organizationId: 'org-1', userId: 'user-1', plan: 'PRO',
      reason: 'technical_issues', feedback: 'Details',
    });
  });

  it('does not store skipped feedback and defaults text-only feedback to other', async () => {
    const { service, repository } = build();

    expect(await service.recordAfterCancellation('org-1', 'user-1', { feedback: '  ' }, 'PRO'))
      .toEqual({ stored: false });
    expect(repository.create).not.toHaveBeenCalled();

    await service.recordAfterCancellation('org-1', 'user-1', { feedback: 'Short' }, 'PRO');
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ reason: 'other' }));
  });

  it('requires a scheduled cancellation for email-link submissions', async () => {
    const { service, subscriptions, repository } = build();
    subscriptions.getSubscription.mockResolvedValue({ subscriptionTier: 'PRO', cancelAt: null });

    await expect(service.recordScheduledCancellationFeedback('org-1', 'user-1', { reason: 'other' }))
      .rejects.toThrow('No scheduled cancellation was found');
    expect(repository.create).not.toHaveBeenCalled();
  });
});
