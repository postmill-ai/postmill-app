import { describe, expect, it, vi } from 'vitest';
import { SubscriptionGrantIntentRepository } from './subscription-grant-intent.repository';

function build() {
  const intent = {
    findUnique: vi.fn(),
    upsert: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
  const repository = new SubscriptionGrantIntentRepository({
    model: { subscriptionGrantIntent: intent },
  } as any);
  return { repository, intent };
}

const snapshot = {
  organizationId: 'org-1',
  userId: 'user-1',
  tier: 'TEAM' as const,
  previousPaymentId: 'cus_1',
  previousPaymentProvider: 'stripe',
  previousTier: 'PRO',
  previousProvider: 'stripe',
  vendorProvider: 'stripe',
  vendorCustomerRef: 'cus_1',
};

describe('SubscriptionGrantIntentRepository', () => {
  it('upserts the intent snapshot before vendor cancellation without clearing a prior cancel marker', async () => {
    const { repository, intent } = build();
    // Existing row has vendorCanceledAt set; the update must not reset it so a
    // retry that changes the target tier still skips a repeated vendor cancel.
    await repository.begin(snapshot);
    expect(intent.upsert).toHaveBeenCalledWith({
      where: { organizationId: 'org-1' },
      create: { ...snapshot, status: 'pending' },
      update: {
        userId: 'user-1',
        tier: 'TEAM',
        previousPaymentId: 'cus_1',
        previousPaymentProvider: 'stripe',
        previousTier: 'PRO',
        previousProvider: 'stripe',
        vendorProvider: 'stripe',
        vendorCustomerRef: 'cus_1',
        lastError: null,
      },
    });
    expect(intent.upsert.mock.calls[0][0].update).not.toHaveProperty('vendorCanceledAt');
  });

  it('records the vendor cancellation outcome and failure, then clears the intent', async () => {
    const { repository, intent } = build();
    await repository.markVendorCanceled('org-1', 'stripe', 'cus_1');
    expect(intent.update).toHaveBeenCalledWith({
      where: { organizationId: 'org-1' },
      data: expect.objectContaining({
        status: 'vendor_canceled',
        vendorProvider: 'stripe',
        vendorCustomerRef: 'cus_1',
        lastError: null,
      }),
    });
    await repository.recordFailure('org-1', 'local write failed');
    expect(intent.update).toHaveBeenLastCalledWith({
      where: { organizationId: 'org-1' },
      data: { lastError: 'local write failed' },
    });
    await repository.clear('org-1');
    expect(intent.deleteMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1' },
    });
  });
});
