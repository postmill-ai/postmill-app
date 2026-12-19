import { Injectable } from '@nestjs/common';
import { SubscriptionTier } from '@prisma/client';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

export interface SubscriptionGrantIntentSnapshot {
  organizationId: string;
  userId: string;
  tier: SubscriptionTier;
  previousPaymentId: string | null;
  previousPaymentProvider: string | null;
  previousTier: string | null;
  previousProvider: string | null;
  vendorProvider: string | null;
  vendorCustomerRef: string | null;
  /**
   * True only when retrying the same recorded grant snapshot. A new snapshot
   * must clear any stale vendor-cancellation marker instead of inheriting it.
   */
  resumeVendorCancellation?: boolean;
}

/**
 * Durable recovery record for an operator plan grant. The row is written
 * before the vendor subscription is cancelled so the previous binding and the
 * vendor cancellation outcome survive a failed local write or process crash.
 * A later grant attempt reconciles the pending row instead of starting over.
 */
@Injectable()
export class SubscriptionGrantIntentRepository {
  constructor(
    private readonly _intent: PrismaRepository<'subscriptionGrantIntent'>
  ) {}

  get(organizationId: string) {
    return this._intent.model.subscriptionGrantIntent.findUnique({
      where: { organizationId },
    });
  }

  async begin(data: SubscriptionGrantIntentSnapshot) {
    const { resumeVendorCancellation = false, ...snapshot } = data;
    return this._intent.model.subscriptionGrantIntent.upsert({
      where: { organizationId: snapshot.organizationId },
      create: {
        ...snapshot,
        status: 'pending',
      },
      update: {
        userId: snapshot.userId,
        tier: snapshot.tier,
        previousPaymentId: snapshot.previousPaymentId,
        previousPaymentProvider: snapshot.previousPaymentProvider,
        previousTier: snapshot.previousTier,
        previousProvider: snapshot.previousProvider,
        vendorProvider: snapshot.vendorProvider,
        vendorCustomerRef: snapshot.vendorCustomerRef,
        lastError: null,
        // A rewritten intent must not inherit an old cancellation marker. Only
        // a retry of the same snapshot keeps its recorded vendor outcome.
        ...(resumeVendorCancellation
          ? {}
          : { status: 'pending', vendorCanceledAt: null }),
      },
    });
  }

  markVendorCanceled(
    organizationId: string,
    provider: string,
    customerRef: string
  ) {
    return this._intent.model.subscriptionGrantIntent.update({
      where: { organizationId },
      data: {
        status: 'vendor_canceled',
        vendorProvider: provider,
        vendorCustomerRef: customerRef,
        vendorCanceledAt: new Date(),
        lastError: null,
      },
    });
  }

  recordFailure(organizationId: string, error: string) {
    return this._intent.model.subscriptionGrantIntent.update({
      where: { organizationId },
      data: { lastError: error },
    });
  }

  clear(organizationId: string) {
    return this._intent.model.subscriptionGrantIntent.deleteMany({
      where: { organizationId },
    });
  }
}
