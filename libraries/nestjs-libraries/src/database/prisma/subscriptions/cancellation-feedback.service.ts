import { BadRequestException, Injectable } from '@nestjs/common';
import { SubscriptionTier } from '@prisma/client';
import { CancellationFeedbackRepository } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/cancellation-feedback.repository';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';

export interface CancellationFeedbackInput {
  reason?: string;
  feedback?: string;
}

@Injectable()
export class CancellationFeedbackService {
  constructor(
    private readonly _feedback: CancellationFeedbackRepository,
    private readonly _subscriptions: SubscriptionService
  ) {}

  async recordAfterCancellation(
    organizationId: string,
    userId: string,
    input: CancellationFeedbackInput,
    plan: SubscriptionTier
  ) {
    return this._record(organizationId, userId, input, plan);
  }

  async recordScheduledCancellationFeedback(
    organizationId: string,
    userId: string,
    input: CancellationFeedbackInput
  ) {
    const subscription = await this._subscriptions.getSubscription(organizationId);
    if (!subscription?.cancelAt) {
      throw new BadRequestException('No scheduled cancellation was found');
    }
    return this._record(
      organizationId,
      userId,
      input,
      subscription.subscriptionTier
    );
  }

  private async _record(
    organizationId: string,
    userId: string,
    input: CancellationFeedbackInput,
    plan: SubscriptionTier
  ) {
    const feedback = input.feedback?.trim() || undefined;
    if (!input.reason && !feedback) {
      return { stored: false };
    }
    const row = await this._feedback.create({
      organizationId,
      userId,
      plan,
      reason: input.reason || 'other',
      feedback,
    });
    return { stored: true, id: row.id };
  }
}
