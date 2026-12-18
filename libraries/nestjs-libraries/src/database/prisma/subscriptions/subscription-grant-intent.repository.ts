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
    return this._intent.model.subscriptionGrantIntent.upsert({
      where: { organizationId: data.organizationId },
      create: {
        ...data,
        status: 'pending',
      },
      update: {
        userId: data.userId,
        tier: data.tier,
        previousPaymentId: data.previousPaymentId,
        previousPaymentProvider: data.previousPaymentProvider,
        previousTier: data.previousTier,
        previousProvider: data.previousProvider,
        vendorProvider: data.vendorProvider,
        vendorCustomerRef: data.vendorCustomerRef,
        lastError: null,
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
